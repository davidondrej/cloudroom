import {
  getPreparedLower,
  isAsciiString,
  lowerStringFast,
  matchKnownAsciiInto,
  matchPreparedInto,
  matchRawInto,
  prepareQuery,
  prepareText,
  scanRawSubseq,
  type MatchOutput,
  type PreparedQuery,
  type PreparedText,
} from "./fzf.js";
import {
  countOccurrencesFrom,
  isSubsequenceFrom,
  range,
  sorted,
} from "./match.js";
import { TopKPaths, type MatchExtra, type PendingMatch } from "./top-k.js";

export interface PathEntry<T> {
  item: T;
  path: string;
}
export interface PathMatch<T> extends PathEntry<T> {
  score: number;
  start: number;
  positions: number[];
}
export interface PathMatcher<T> {
  search(query: string, limit: number): SearchResultItem<T>[];
}

type SearchResultItem<T> = { item: T; score: number; positions: number[] };
interface SegmentHit {
  score: number;
  start: number;
}
interface DirPartHit {
  matched: Uint8Array;
  scores: Int32Array;
  starts: Int32Array;
  count: number;
}
interface DirTable {
  segTexts: string[];
  segLowerTexts: string[];
  segPrepared: PreparedText[] | null;
  parentPaths: string[];
  parentLowerPaths: string[];
  parentSlashCounts: Int32Array;
  parentSegIds: Int32Array[];
  parentSegStarts: Int32Array[];
  parentEntryIndices: Int32Array[];
}
interface PathStore {
  prepared: PreparedText[];
  lowerPaths: Array<string | null>;
  isAscii: Uint8Array;
  lo: Int32Array;
  hi: Int32Array;
  up: Int32Array;
  normLen: Int32Array;
  slashes: Int32Array;
  baseStart: Int32Array;
  lowerBaseStart: Int32Array;
  maxLen: number;
  maxLowerLen: number;
}

function getStoreLowerPath(
  st: PathStore,
  paths: readonly string[],
  idx: number,
): string {
  let lower = st.lowerPaths[idx] ?? null;
  if (lower === null) {
    const prep = st.prepared[idx]!;
    lower = prep.isAscii ? getPreparedLower(prep) : paths[idx]!.toLowerCase();
    st.lowerPaths[idx] = lower;
  }
  return lower;
}
interface SearchState {
  plainPq: PreparedQuery | null;
  leafPq: PreparedQuery | null;
  partPqs: PreparedQuery[] | null;
  dirTable: DirTable | null;
  out: MatchOutput;
}

const TIER_FOLDER = 1_000_000;
const TIER_SLASH = 2_000_000;
const TIER_PREFIX = 3_000_000;
const FOLDER_EXACT = 30_000;
const FOLDER_PREFIX = 25_000;
const ROOT_BONUS = 5_000;
const NEXT_SEG_BONUS = 5_000;
const LEAF_BONUS = 50_000;
const BASE_CONTAINS = 10_000;
const BASE_SUBSEQ = 5_000;
const PATH_CONTAINS = 1_000;
const REPEAT_BONUS = 500;
const NO_FOLDER = -0x7fffffff;
const MIN_FOLDER_QUERY = 2;
const MAX_SLASH_SEGMENTS = 8;
const MAX_QUERY_LENGTH = 256;

// Exact upper bound on fzf V2/V1 scores: first char <= 32, rest <= 24, gaps <= -1.
const maxMatchScore = (m: number) => (m <= 0 ? 0 : 32 + 24 * (m - 1));
const maxPlainScore = (qLen: number, maxLen: number) =>
  maxMatchScore(qLen) +
  BASE_CONTAINS +
  BASE_SUBSEQ +
  PATH_CONTAINS +
  Math.floor(maxLen / Math.max(qLen, 1)) * REPEAT_BONUS;

const normalizePath = (p: string) =>
  p.includes("\\") ? p.replaceAll("\\", "/") : p;

function isLowerQuery(q: string): boolean {
  if (isAsciiString(q)) {
    for (let i = 0; i < q.length; i++) {
      const c = q.charCodeAt(i);
      if (c >= 65 && c <= 90) return false;
    }
    return true;
  }
  return q === q.toLowerCase();
}

function countSlashes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 47) n++;
  return n;
}

function isSlashOnly(q: string): boolean {
  for (let i = 0; i < q.length; i++) if (q.charCodeAt(i) !== 47) return false;
  return q.length > 0;
}

function startsWithSmartCase(
  p: string,
  pre: string,
  lower: boolean,
  ascii: boolean,
): boolean {
  if (!lower) return p.startsWith(pre);
  if (!ascii) return p.toLowerCase().startsWith(pre);
  if (p.length < pre.length) return false;
  for (let i = 0; i < pre.length; i++) {
    const r = p.charCodeAt(i);
    if (r >= 128) return p.toLowerCase().startsWith(pre);
    if ((r >= 65 && r <= 90 ? r + 32 : r) !== pre.charCodeAt(i)) return false;
  }
  return true;
}

function firstItems<T>(
  items: readonly T[],
  limit: number,
): SearchResultItem<T>[] {
  const n = Math.min(limit, items.length);
  const out = new Array<SearchResultItem<T>>(n);
  for (let i = 0; i < n; i++)
    out[i] = { item: items[i]!, score: 0, positions: [] };
  return out;
}

function pathRel(
  val: string,
  base: number,
  q: string,
  ascii: boolean,
  minReq: number,
): number {
  const first = val.indexOf(q);
  if (first < 0) {
    if (minReq > BASE_SUBSEQ) return -1;
    return isSubsequenceFrom(q, val, base, ascii)
      ? BASE_SUBSEQ
      : minReq > 0
        ? -1
        : 0;
  }
  const rep =
    (1 + countOccurrencesFrom(val, q, first + q.length)) * REPEAT_BONUS;
  if (first >= base || val.indexOf(q, base) >= 0) {
    const exact = BASE_CONTAINS + BASE_SUBSEQ + PATH_CONTAINS + rep;
    return exact >= minReq ? exact : -1;
  }
  const partial = PATH_CONTAINS + rep;
  if (partial + BASE_SUBSEQ < minReq) return -1;
  const exact =
    partial + (isSubsequenceFrom(q, val, base, ascii) ? BASE_SUBSEQ : 0);
  return exact >= minReq ? exact : -1;
}

const scoreSeg = (seg: string, text: string, q: string) =>
  text === q
    ? FOLDER_EXACT
    : text.startsWith(q)
      ? FOLDER_PREFIX - Math.max(seg.length - q.length, 0)
      : NO_FOLDER;

function buildDirTable(
  paths: readonly string[],
  st: PathStore | null,
): DirTable {
  const segTexts: string[] = [];
  const segLowerTexts: string[] = [];
  const segPrepared: PreparedText[] | null = st !== null ? [] : null;
  const segMap = new Map<string, number>();
  const parentPaths: string[] = [];
  const parentLowerPaths: string[] = [];
  const parentSlashList: number[] = [];
  const parentSegIds: Int32Array[] = [];
  const parentSegStarts: Int32Array[] = [];
  const groups: number[][] = [];
  const pMap = new Map<string, number>();

  for (let i = 0; i < paths.length; i++) {
    const p = paths[i]!;
    const base = st !== null ? st.baseStart[i]! : p.lastIndexOf("/") + 1;
    const parent = base === 0 ? "" : p.slice(0, base);
    let pid = pMap.get(parent);
    if (pid === undefined) {
      pid = parentPaths.length;
      pMap.set(parent, pid);
      parentPaths.push(parent);
      const ascii = st !== null ? st.isAscii[i] === 1 : isAsciiString(parent);
      parentLowerPaths.push(
        base === 0
          ? ""
          : ascii && st !== null
            ? getStoreLowerPath(st, paths, i).slice(0, base)
            : lowerStringFast(parent, ascii),
      );
      const dirs = st !== null ? st.slashes[i]! : countSlashes(parent);
      parentSlashList.push(dirs);
      const ids = new Int32Array(dirs);
      const starts = new Int32Array(dirs);
      let sIdx = 0;
      let start = 0;
      for (let pos = 0; pos < base; pos++) {
        if (parent.charCodeAt(pos) !== 47) continue;
        const seg = parent.slice(start, pos);
        let sid = segMap.get(seg);
        if (sid === undefined) {
          sid = segTexts.length;
          segMap.set(seg, sid);
          segTexts.push(seg);
          if (segPrepared !== null) {
            const prep = prepareText(seg);
            segPrepared.push(prep);
            segLowerTexts.push(
              prep.isAscii ? getPreparedLower(prep) : seg.toLowerCase(),
            );
          } else {
            segLowerTexts.push(lowerStringFast(seg, isAsciiString(seg)));
          }
        }
        ids[sIdx] = sid;
        starts[sIdx++] = start;
        start = pos + 1;
      }
      parentSegIds.push(ids);
      parentSegStarts.push(starts);
      groups.push([i]);
    } else {
      groups[pid]!.push(i);
    }
  }
  return {
    segTexts,
    segLowerTexts,
    segPrepared,
    parentPaths,
    parentLowerPaths,
    parentSlashCounts: Int32Array.from(parentSlashList),
    parentSegIds,
    parentSegStarts,
    parentEntryIndices: groups.map((g) => Int32Array.from(g)),
  };
}

function canDirPrefixMatch(
  ids: Int32Array,
  hits: readonly DirPartHit[],
  req: number,
): boolean {
  let end = ids.length - 1;
  for (let p = req - 1; p >= 0; p--) {
    const matched = hits[p]!.matched;
    while (end >= 0 && matched[ids[end]!] === 0) end--;
    if (end < 0) return false;
    end--;
  }
  return true;
}

interface SlashCtx {
  t: DirTable;
  hits: DirPartHit[];
  trailing: boolean;
  latest: Int32Array;
}

function matchSegs(
  ctx: SlashCtx,
  pIdx: number,
  leafStart: number,
  leafText: string,
  leafHit: SegmentHit | null,
) {
  const { t, hits, trailing, latest } = ctx;
  const ids = t.parentSegIds[pIdx]!;
  const starts = t.parentSegStarts[pIdx]!;
  const dirLen = ids.length;
  let end = trailing ? dirLen - 1 : dirLen;
  for (let p = hits.length - 1; p >= 0; p--) {
    if (end === dirLen) {
      if (p === hits.length - 1 && leafHit !== null) {
        latest[p] = dirLen;
        end = dirLen - 1;
        continue;
      }
      end = dirLen - 1;
    }
    const m = hits[p]!.matched;
    while (end >= 0 && m[ids[end]!] === 0) end--;
    if (end < 0) return null;
    latest[p] = end--;
  }
  let score = 0;
  let start = Infinity;
  let next = 0;
  const segStarts = new Array<number>(hits.length);
  const segDirIds = new Array<number>(hits.length);
  for (let p = 0; p < hits.length; p++) {
    const h = hits[p]!;
    const through = latest[p]!;
    const dEnd = through < dirLen ? through : dirLen - 1;
    let bIdx = -1;
    let bDir = -1;
    let bLen = Infinity;
    let bScore = -Infinity;
    let bStart = 0;
    for (let idx = next; idx <= dEnd; idx++) {
      const sid = ids[idx]!;
      if (h.matched[sid] === 0) continue;
      const hs = h.scores[sid]!;
      const ht = h.starts[sid]!;
      const len = t.segTexts[sid]!.length;
      if (
        hs > bScore ||
        (hs === bScore && (ht < bStart || (ht === bStart && len < bLen)))
      ) {
        bIdx = idx;
        bDir = sid;
        bLen = len;
        bScore = hs;
        bStart = ht;
      }
    }
    if (
      through === dirLen &&
      p === hits.length - 1 &&
      leafHit !== null &&
      (leafHit.score > bScore ||
        (leafHit.score === bScore &&
          (leafHit.start < bStart ||
            (leafHit.start === bStart && leafText.length < bLen))))
    ) {
      bIdx = dirLen;
      bDir = -1;
      bScore = leafHit.score;
      bStart = leafHit.start;
    }
    if (bScore === -Infinity) return null;
    const segStart = bIdx === dirLen ? leafStart : starts[bIdx]!;
    segStarts[p] = segStart;
    segDirIds[p] = bDir;
    if (segStart + bStart < start) start = segStart + bStart;
    score += bScore + (bIdx === next ? NEXT_SEG_BONUS : 0);
    next = bIdx + 1;
  }
  if (leafHit !== null) score += LEAF_BONUS + leafHit.score;
  return {
    score: TIER_SLASH + score,
    start: start === Infinity ? 0 : start,
    segStarts,
    segDirIds,
  };
}

function relFor(
  idx: number,
  path: string,
  paths: readonly string[] | null,
  q: string,
  lowerQ: boolean,
  st: PathStore | null,
  minReq: number,
  knownAscii?: boolean,
): number {
  const ascii =
    st !== null ? st.isAscii[idx] === 1 : (knownAscii ?? isAsciiString(path));
  const val =
    st !== null
      ? lowerQ
        ? getStoreLowerPath(st, paths!, idx)
        : path
      : lowerQ
        ? lowerStringFast(path, ascii)
        : path;
  const base =
    st !== null
      ? lowerQ
        ? st.lowerBaseStart[idx]!
        : st.baseStart[idx]!
      : val.lastIndexOf("/") + 1;
  return pathRel(val, base, q, ascii, minReq);
}

function runFolderNameTier(
  t: DirTable,
  paths: readonly string[],
  q: string,
  lowerQ: boolean,
  topK: TopKPaths,
) {
  const segScores = new Int32Array(t.segTexts.length);
  const src = lowerQ ? t.segLowerTexts : t.segTexts;
  let any = false;
  for (let s = 0; s < segScores.length; s++) {
    const sc = scoreSeg(t.segTexts[s]!, src[s]!, q);
    segScores[s] = sc;
    if (sc !== NO_FOLDER) any = true;
  }
  if (!any) return;
  const extra: MatchExtra = { length: q.length };
  for (let p = 0; p < t.parentPaths.length; p++) {
    const ids = t.parentSegIds[p]!;
    if (ids.length === 0) continue;
    const starts = t.parentSegStarts[p]!;
    let bestScore = NO_FOLDER;
    let bestStart = 0;
    for (let s = 0; s < ids.length; s++) {
      const sc = segScores[ids[s]!]!;
      if (sc === NO_FOLDER) continue;
      const total = starts[s]! === 0 ? sc + ROOT_BONUS : sc;
      if (total > bestScore) {
        bestScore = total;
        bestStart = starts[s]!;
      }
    }
    const score = TIER_FOLDER + bestScore;
    if (bestScore === NO_FOLDER || score < topK.minScore()) continue;
    for (const idx of t.parentEntryIndices[p]!) {
      topK.record("folderName", idx, paths[idx]!, score, bestStart, extra);
    }
  }
}

function runSlashTier(
  t: DirTable,
  paths: readonly string[],
  st: PathStore | null,
  q: string,
  topK: TopKPaths,
  s: SearchState,
): void {
  const parts = q.split("/").filter(Boolean);
  if (parts.length === 0 || parts.length > MAX_SLASH_SEGMENTS) return;
  const trailing = q.endsWith("/");
  const segCount = t.segTexts.length;
  const partPqs = new Array<PreparedQuery>(parts.length);
  const hits = new Array<DirPartHit>(parts.length);
  const cache = new Map<string, { pq: PreparedQuery; hit: DirPartHit }>();
  const reqDir = trailing ? parts.length : parts.length - 1;
  let impossible = false;
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p]!;
    let c = cache.get(part);
    if (c === undefined) {
      const pq = prepareQuery(part, "smart-case");
      const matched = new Uint8Array(segCount);
      const scores = new Int32Array(segCount);
      const starts = new Int32Array(segCount);
      let count = 0;
      for (let i = 0; i < segCount; i++) {
        const ok = t.segPrepared
          ? matchPreparedInto(t.segPrepared[i]!, pq, s.out, false)
          : matchRawInto(t.segTexts[i]!, pq, s.out, false);
        if (!ok) continue;
        matched[i] = 1;
        scores[i] = s.out.score;
        starts[i] = s.out.start;
        count++;
      }
      c = { pq, hit: { matched, scores, starts, count } };
      cache.set(part, c);
    }
    partPqs[p] = c.pq;
    hits[p] = c.hit;
    if (p < reqDir && c.hit.count === 0) impossible = true;
  }
  s.partPqs = partPqs;
  if (impossible) return;
  const lastPq = partPqs[parts.length - 1]!;
  const lastCount = hits[parts.length - 1]!.count;
  const minSegs = parts.length + (trailing ? 1 : 0);
  const ctx: SlashCtx = {
    t,
    hits,
    trailing,
    latest: new Int32Array(parts.length),
  };
  const leafBox: SegmentHit = { score: 0, start: 0 };
  for (let p = 0; p < t.parentPaths.length; p++) {
    const ids = t.parentSegIds[p]!;
    if (ids.length + 1 < minSegs || !canDirPrefixMatch(ids, hits, reqDir))
      continue;
    const dirOnly =
      trailing || (lastCount > 0 && canDirPrefixMatch(ids, hits, parts.length))
        ? matchSegs(ctx, p, 0, "", null)
        : null;
    for (const idx of t.parentEntryIndices[p]!) {
      if (
        st !== null &&
        ((lastPq.loMask & ~st.lo[idx]!) !== 0 ||
          (lastPq.hiMask & ~st.hi[idx]!) !== 0 ||
          (lastPq.caseSensitive && (lastPq.upperMask & ~st.up[idx]!) !== 0))
      ) {
        if (dirOnly && dirOnly.score >= topK.minScore()) {
          topK.record("slash", idx, paths[idx]!, dirOnly.score, dirOnly.start, {
            segStarts: dirOnly.segStarts,
            segDirIds: dirOnly.segDirIds,
          });
        }
        continue;
      }
      const path = paths[idx]!;
      const ls = st ? st.baseStart[idx]! : path.lastIndexOf("/") + 1;
      const leaf = path.slice(ls);
      let res = dirOnly;
      if (matchRawInto(leaf, lastPq, s.out, false)) {
        leafBox.score = s.out.score;
        leafBox.start = s.out.start;
        res = matchSegs(ctx, p, ls, leaf, leafBox);
      }
      if (res && res.score >= topK.minScore()) {
        topK.record("slash", idx, path, res.score, res.start, {
          segStarts: res.segStarts,
          segDirIds: res.segDirIds,
        });
      }
    }
  }
}

function runPlain(
  paths: readonly string[],
  q: string,
  qSlashes: number,
  lowerQ: boolean,
  st: PathStore | null,
  topK: TopKPaths,
  state: SearchState,
  oneShotMaxLen = Infinity,
): void {
  const pq = prepareQuery(q, "smart-case");
  state.plainPq = pq;
  const qLen = pq.pattern.length;
  const maxFuzzy = maxMatchScore(qLen);
  const storeMax =
    st !== null
      ? maxPlainScore(qLen, lowerQ ? st.maxLowerLen : st.maxLen)
      : Number.isFinite(oneShotMaxLen)
        ? maxPlainScore(qLen, lowerQ ? oneShotMaxLen * 3 : oneShotMaxLen)
        : Infinity;
  if (topK.minScore() > storeMax) return;

  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]!;
    if (st !== null) {
      if (st.slashes[i]! < qSlashes || qLen > st.normLen[i]!) continue;
      if ((pq.loMask & ~st.lo[i]!) !== 0 || (pq.hiMask & ~st.hi[i]!) !== 0)
        continue;
      if (pq.caseSensitive && (pq.upperMask & ~st.up[i]!) !== 0) continue;
    } else if (qSlashes > 0 && countSlashes(path) < qSlashes) {
      continue;
    }
    const minScore = topK.minScore();
    let rel = -1;
    if (topK.isFull()) {
      if (minScore > storeMax) break;
      if (
        st === null &&
        minScore > maxPlainScore(qLen, lowerQ ? path.length * 3 : path.length)
      ) {
        continue;
      }
      const needed = minScore - maxFuzzy;
      if (needed > 0) {
        rel = relFor(i, path, paths, q, lowerQ, st, needed);
        if (rel < 0) continue;
      }
    }
    if (!topK.canBeat(path, rel >= 0 ? maxFuzzy + rel : Infinity)) continue;
    const ok = st
      ? matchPreparedInto(st.prepared[i]!, pq, state.out, false)
      : matchRawInto(path, pq, state.out, false);
    if (!ok) continue;
    const score =
      state.out.score +
      (rel >= 0 ? rel : relFor(i, path, paths, q, lowerQ, st, -Infinity));
    topK.record("plain", i, path, score, state.out.start);
  }
}

interface PrefixCtx {
  paths: readonly string[];
  cut: number;
  leaf: string;
  leafLower: boolean;
  st: PathStore | null;
  topK: TopKPaths;
  s: SearchState;
}

function tryPrefixLeaf(ctx: PrefixCtx, idx: number, path: string): boolean {
  const { paths, cut, leaf, leafLower, st, topK, s } = ctx;
  const leafRaw = path.slice(cut);
  if (!matchRawInto(leafRaw, s.leafPq!, s.out, false)) return false;
  const ascii = st ? st.isAscii[idx] === 1 : isAsciiString(leafRaw);
  const val = leafLower
    ? st && ascii
      ? getStoreLowerPath(st, paths, idx).slice(cut)
      : lowerStringFast(leafRaw, ascii)
    : leafRaw;
  const rel = pathRel(val, val.lastIndexOf("/") + 1, leaf, ascii, -Infinity);
  const score = TIER_PREFIX + s.out.score + rel;
  topK.record("prefixLeaf", idx, path, score, 0, { cut, leafRaw });
  return true;
}

function scoreParent(
  parent: string,
  ls: number,
  q: string,
  lowerQ: boolean,
  segCache: Map<string, number>,
): { score: number; start: number } | null {
  let best = NO_FOLDER;
  let bestStart = 0;
  for (let pos = 0, start = 0; pos <= ls; pos++) {
    if (parent.charCodeAt(pos) !== 47) continue;
    const seg = parent.slice(start, pos);
    let sc = segCache.get(seg);
    if (sc === undefined) {
      const txt = lowerQ ? lowerStringFast(seg, isAsciiString(seg)) : seg;
      sc = scoreSeg(seg, txt, q);
      segCache.set(seg, sc);
    }
    if (sc !== NO_FOLDER) {
      const total = start === 0 ? sc + ROOT_BONUS : sc;
      if (total > best) {
        best = total;
        bestStart = start;
      }
    }
    start = pos + 1;
  }
  return best === NO_FOLDER
    ? null
    : { score: TIER_FOLDER + best, start: bestStart };
}

function finishSlash(
  paths: readonly string[],
  st: PathStore | null,
  q: string,
  qSlashes: number,
  preMatched: boolean,
  topK: TopKPaths,
  s: SearchState,
  oneShotMaxLen = Infinity,
): void {
  if (preMatched && q.endsWith("/")) return;
  s.dirTable ??= buildDirTable(paths, st);
  runSlashTier(s.dirTable, paths, st, q, topK, s);
  if (!preMatched) {
    runPlain(paths, q, qSlashes, isLowerQuery(q), st, topK, s, oneShotMaxLen);
  }
}

function materialize<T>(
  items: readonly T[],
  ordered: readonly PendingMatch[],
  st: PathStore | null,
  s: SearchState,
  getRawPath: (idx: number) => string,
): SearchResultItem<T>[] {
  const dt = s.dirTable;
  const out = s.out;
  const res = new Array<SearchResultItem<T>>(ordered.length);
  for (let i = 0; i < ordered.length; i++) {
    const m = ordered[i]!;
    let positions: number[];
    if (m.kind === "plain") {
      if (st) matchPreparedInto(st.prepared[m.idx]!, s.plainPq!, out, true);
      else matchRawInto(m.path, s.plainPq!, out, true);
      positions = out.positions!;
    } else if (m.kind === "folderName") {
      positions = range(m.start, m.length!);
    } else if (m.kind === "prefixOnly") {
      positions = range(0, m.cut!);
    } else if (m.kind === "prefixLeaf") {
      const cut = m.cut!;
      matchRawInto(m.leafRaw!, s.leafPq!, out, true);
      const lp = out.positions!;
      positions = new Array<number>(cut + lp.length);
      for (let k = 0; k < cut; k++) positions[k] = k;
      for (let k = 0; k < lp.length; k++) positions[cut + k] = cut + lp[k]!;
    } else {
      const col: number[] = [];
      for (let p = 0; p < m.segDirIds!.length; p++) {
        const sid = m.segDirIds![p]!;
        const pq = s.partPqs![p]!;
        if (sid >= 0) {
          if (dt!.segPrepared)
            matchPreparedInto(dt!.segPrepared[sid]!, pq, out, true);
          else matchRawInto(dt!.segTexts[sid]!, pq, out, true);
        } else {
          const full = getRawPath(m.idx);
          const ls = st ? st.baseStart[m.idx]! : full.lastIndexOf("/") + 1;
          matchRawInto(full.slice(ls), pq, out, true);
        }
        const pos = out.positions!;
        for (let k = 0; k < pos.length; k++)
          col.push(m.segStarts![p]! + pos[k]!);
      }
      positions = sorted(col);
    }
    res[i] = { item: items[m.idx]!, score: m.score, positions };
  }
  return res;
}

/**
 * Prepares paths once into flat typed arrays plus a lazily built
 * directory-deduplicated index for repeated `@`-mention keystroke searches.
 */
export function createPathMatcher<T>(
  items: readonly T[],
  getPath: (item: T) => string,
): PathMatcher<T> {
  const n = items.length;
  const paths = new Array<string>(n);
  const st: PathStore = {
    prepared: new Array<PreparedText>(n),
    lowerPaths: new Array<string | null>(n),
    isAscii: new Uint8Array(n),
    lo: new Int32Array(n),
    hi: new Int32Array(n),
    up: new Int32Array(n),
    normLen: new Int32Array(n),
    slashes: new Int32Array(n),
    baseStart: new Int32Array(n),
    lowerBaseStart: new Int32Array(n),
    maxLen: 0,
    maxLowerLen: 0,
  };
  for (let i = 0; i < n; i++) {
    const p = normalizePath(getPath(items[i]!));
    const prep = prepareText(p);
    const lp = prep.isAscii ? prep.lower : p.toLowerCase();
    let slashes = 0;
    let ls = -1;
    for (let k = 0; k < p.length; k++) {
      if (p.charCodeAt(k) === 47) {
        slashes++;
        ls = k;
      }
    }
    const lpLen = prep.isAscii ? p.length : lp!.length;
    paths[i] = p;
    st.prepared[i] = prep;
    st.lowerPaths[i] = lp;
    st.isAscii[i] = prep.isAscii ? 1 : 0;
    st.lo[i] = prep.loMask;
    st.hi[i] = prep.hiMask;
    st.up[i] = prep.upperMask;
    st.normLen[i] = prep.normalized.length;
    st.slashes[i] = slashes;
    st.baseStart[i] = ls + 1;
    st.lowerBaseStart[i] = (prep.isAscii ? ls : lp!.lastIndexOf("/")) + 1;
    if (p.length > st.maxLen) st.maxLen = p.length;
    if (lpLen > st.maxLowerLen) st.maxLowerLen = lpLen;
  }
  let dirs: DirTable | null = null;
  const ensureDirs = () => (dirs ??= buildDirTable(paths, st));
  const out: MatchOutput = { score: 0, start: 0, positions: null };

  return {
    search(rawQuery: string, limit: number) {
      if (limit <= 0 || n === 0) return [];
      if (!rawQuery) return firstItems(items, limit);
      const q = normalizePath(rawQuery);
      if (q.length > MAX_QUERY_LENGTH || isSlashOnly(q)) return [];
      const topK = new TopKPaths(limit);
      const s: SearchState = {
        plainPq: null,
        leafPq: null,
        partPqs: null,
        dirTable: null,
        out,
      };
      if (!q.includes("/")) {
        const lowerQ = isLowerQuery(q);
        if (q.length >= MIN_FOLDER_QUERY)
          runFolderNameTier(ensureDirs(), paths, q, lowerQ, topK);
        runPlain(paths, q, 0, lowerQ, st, topK, s);
      } else {
        const qSlashes = countSlashes(q);
        const cut = q.lastIndexOf("/") + 1;
        const pre = q.slice(0, cut);
        const leaf = q.slice(cut);
        const preLower = isLowerQuery(pre);
        const leafLower = leaf ? isLowerQuery(leaf) : false;
        s.leafPq = leaf ? prepareQuery(leaf, "smart-case") : null;
        const dt = ensureDirs();
        s.dirTable = dt;
        const pCtx: PrefixCtx = { paths, cut, leaf, leafLower, st, topK, s };
        const preExtra: MatchExtra = { cut };
        let preMatched = false;
        for (let p = 0; p < dt.parentPaths.length; p++) {
          if (dt.parentSlashCounts[p]! < qSlashes) continue;
          const src = preLower ? dt.parentLowerPaths[p]! : dt.parentPaths[p]!;
          if (!src.startsWith(pre)) continue;
          for (const idx of dt.parentEntryIndices[p]!) {
            if (!leaf) {
              preMatched = true;
              topK.record(
                "prefixOnly",
                idx,
                paths[idx]!,
                TIER_PREFIX,
                0,
                preExtra,
              );
            } else if (tryPrefixLeaf(pCtx, idx, paths[idx]!)) {
              preMatched = true;
            }
          }
        }
        finishSlash(paths, st, q, qSlashes, preMatched, topK, s);
      }
      return materialize(items, topK.sorted(), st, s, (idx) => paths[idx]!);
    },
  };
}

/**
 * One-shot path search avoiding upfront `PreparedText` allocations when a
 * listing is only queried once.
 */
export function searchPathsOnce<T>(
  items: readonly T[],
  getPath: (item: T) => string,
  rawQuery: string,
  limit: number,
): SearchResultItem<T>[] {
  if (limit <= 0 || items.length === 0) return [];
  if (!rawQuery) return firstItems(items, limit);
  const q = normalizePath(rawQuery);
  if (q.length > MAX_QUERY_LENGTH || isSlashOnly(q)) return [];
  const topK = new TopKPaths(limit);
  const s: SearchState = {
    plainPq: null,
    leafPq: null,
    partPqs: null,
    dirTable: null,
    out: { score: 0, start: 0, positions: null },
  };

  if (!q.includes("/")) {
    const lowerQ = isLowerQuery(q);
    const pq = prepareQuery(q, "smart-case");
    s.plainPq = pq;
    const maxFuzzy = maxMatchScore(pq.pattern.length);
    const segCache =
      q.length >= MIN_FOLDER_QUERY ? new Map<string, number>() : null;
    const parentCache =
      segCache !== null
        ? new Map<string, { score: number; start: number } | null>()
        : null;

    for (let i = 0; i < items.length; i++) {
      const raw = getPath(items[i]!);
      // Stage 1: branchless ASCII check + subsequence pre-scan; a pure-ASCII
      // miss can match neither plain nor folderName.
      const scan = scanRawSubseq(raw, pq);
      if (scan === -1) continue;
      const path = normalizePath(raw);
      if (parentCache && segCache) {
        const ls = path.lastIndexOf("/");
        if (ls >= 0) {
          const parent = path.slice(0, ls + 1);
          let best = parentCache.get(parent);
          if (best === undefined) {
            best = scoreParent(parent, ls, q, lowerQ, segCache);
            parentCache.set(parent, best);
          }
          if (best && best.score >= topK.minScore()) {
            topK.record("folderName", i, path, best.score, best.start, {
              length: q.length,
            });
          }
        }
      }
      // Stage 2: prune plain matches by exact score upper bound before V2 DP.
      const knownAscii = scan >= 0;
      const pathMax = maxPlainScore(
        pq.pattern.length,
        lowerQ && !knownAscii ? path.length * 3 : path.length,
      );
      let rel = -1;
      if (topK.isFull()) {
        const minScore = topK.minScore();
        if (minScore > pathMax) continue;
        const needed = minScore - maxFuzzy;
        if (needed > 0) {
          rel = relFor(i, path, null, q, lowerQ, null, needed, knownAscii);
          if (rel < 0) continue;
        }
      }
      if (!topK.canBeat(path, rel >= 0 ? maxFuzzy + rel : pathMax)) continue;
      const ok = knownAscii
        ? matchKnownAsciiInto(path, pq, scan, s.out, false)
        : matchRawInto(path, pq, s.out, false);
      if (!ok) continue;
      const score =
        s.out.score +
        (rel >= 0
          ? rel
          : relFor(i, path, null, q, lowerQ, null, -Infinity, knownAscii));
      topK.record("plain", i, path, score, s.out.start);
    }
    return materialize(items, topK.sorted(), null, s, (idx) =>
      normalizePath(getPath(items[idx]!)),
    );
  }

  const paths = new Array<string>(items.length);
  let maxLen = 0;
  for (let i = 0; i < items.length; i++) {
    const path = normalizePath(getPath(items[i]!));
    paths[i] = path;
    if (path.length > maxLen) maxLen = path.length;
  }
  const qSlashes = countSlashes(q);
  const cut = q.lastIndexOf("/") + 1;
  const pre = q.slice(0, cut);
  const leaf = q.slice(cut);
  const preLower = isLowerQuery(pre);
  const preAscii = isAsciiString(pre);
  const leafLower = leaf ? isLowerQuery(leaf) : false;
  s.leafPq = leaf ? prepareQuery(leaf, "smart-case") : null;
  const pCtx: PrefixCtx = { paths, cut, leaf, leafLower, st: null, topK, s };
  const preExtra: MatchExtra = { cut };
  let preMatched = false;
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]!;
    if (!startsWithSmartCase(path, pre, preLower, preAscii)) continue;
    if (!leaf) {
      preMatched = true;
      topK.record("prefixOnly", i, path, TIER_PREFIX, 0, preExtra);
    } else if (tryPrefixLeaf(pCtx, i, path)) {
      preMatched = true;
    }
  }
  finishSlash(paths, null, q, qSlashes, preMatched, topK, s, maxLen);
  return materialize(items, topK.sorted(), null, s, (idx) => paths[idx]!);
}

export function rankPaths<T>(
  entries: readonly PathEntry<T>[],
  query: string,
): PathMatch<T>[] {
  if (entries.length === 0 || isSlashOnly(query)) return [];
  const matches = createPathMatcher(entries, (e) => e.path).search(
    query,
    entries.length,
  );
  return matches.map((m) => ({
    ...m.item,
    score: m.score,
    start: m.positions[0] ?? 0,
    positions: m.positions,
  }));
}
