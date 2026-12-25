import { createFzf, isAsciiString, type Casing } from "./fzf.js";

export interface Hit<T> {
  item: T;
  score: number;
  start: number;
  positions: ReadonlySet<number>;
}

export interface Searchable {
  text: string;
}

const byNumber = (left: number, right: number) => left - right;

export function createFinder<T extends Searchable>(
  items: readonly T[],
  casing: Casing,
): (query: string) => Hit<T>[] {
  const find = createFzf(
    items.map((item) => item.text),
    casing,
  );
  return (query) =>
    find(query).map(({ index, score, start, positions }) => ({
      item: items[index]!,
      score,
      start,
      positions,
    }));
}

export function sorted(values: Iterable<number>, offset = 0): number[] {
  return [...new Set(values)].sort(byNumber).map((value) => value + offset);
}

export function range(start: number, length: number): number[] {
  const result = new Array<number>(length);
  for (let i = 0; i < length; i++) result[i] = start + i;
  return result;
}

export function isSubsequence(query: string, value: string): boolean {
  const qLen = query.length;
  if (qLen === 0) return true;
  if (isAsciiString(value)) {
    let queryIndex = 0;
    let target = query.charCodeAt(0);
    for (let i = 0; i < value.length; i++) {
      if (value.charCodeAt(i) === target) {
        queryIndex += 1;
        if (queryIndex === qLen) return true;
        target = query.charCodeAt(queryIndex);
      }
    }
    return false;
  }
  let queryIndex = 0;
  for (const char of value) {
    if (char === query[queryIndex]) queryIndex += 1;
    if (queryIndex === qLen) return true;
  }
  return false;
}

export function isSubsequenceFrom(
  query: string,
  value: string,
  startIndex: number,
  valueIsAscii: boolean,
): boolean {
  const qLen = query.length;
  if (qLen === 0) return true;
  if (valueIsAscii) {
    let queryIndex = 0;
    let target = query.charCodeAt(0);
    for (let i = startIndex; i < value.length; i++) {
      if (value.charCodeAt(i) === target) {
        queryIndex += 1;
        if (queryIndex === qLen) return true;
        target = query.charCodeAt(queryIndex);
      }
    }
    return false;
  }
  return isSubsequence(query, value.slice(startIndex));
}

export function countOccurrencesFrom(
  haystack: string,
  needle: string,
  from: number,
): number {
  const needleLen = needle.length;
  if (needleLen === 0) return 0;
  let count = 0;
  let pos = from;
  for (;;) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) return count;
    count += 1;
    pos = idx + needleLen;
  }
}

export function countOccurrences(haystack: string, needle: string): number {
  return countOccurrencesFrom(haystack, needle, 0);
}

export function bestPerKey<M>(
  matches: Iterable<M>,
  key: (match: M) => unknown,
  compare: (left: M, right: M) => number,
): M[] {
  const best = new Map<unknown, M>();
  for (const match of matches) {
    const current = best.get(key(match));
    if (current === undefined || compare(match, current) < 0) {
      best.set(key(match), match);
    }
  }
  return [...best.values()].sort(compare);
}
