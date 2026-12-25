export type MatchKind =
  | "plain"
  | "folderName"
  | "prefixOnly"
  | "prefixLeaf"
  | "slash";

export interface MatchExtra {
  length?: number;
  cut?: number;
  leafRaw?: string;
  segStarts?: number[];
  segDirIds?: number[];
}

export interface PendingMatch extends MatchExtra {
  kind: MatchKind;
  idx: number;
  path: string;
  score: number;
  start: number;
  heapIdx: number;
}

const cmpPending = (a: PendingMatch, b: PendingMatch) =>
  b.score - a.score ||
  a.start - b.start ||
  (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

// Bounded max-heap (worst retained distinct path at heap[0]).
// Equivalent to full sort + dedup-by-path + slice(0, limit).
export class TopKPaths {
  private readonly heap: PendingMatch[] = [];
  private readonly byPath = new Map<string, PendingMatch>();

  constructor(private readonly limit: number) {}

  isFull() {
    return this.heap.length >= this.limit;
  }

  minScore() {
    return this.heap.length < this.limit ? -Infinity : this.heap[0]!.score;
  }

  canBeat(path: string, maxScore: number) {
    const cur = this.byPath.get(path);
    return cur !== undefined
      ? maxScore >= cur.score
      : this.heap.length < this.limit || maxScore >= this.heap[0]!.score;
  }

  record(
    kind: MatchKind,
    idx: number,
    path: string,
    score: number,
    start: number,
    extra?: MatchExtra,
  ): void {
    const make = (heapIdx: number): PendingMatch => ({
      kind,
      idx,
      path,
      score,
      start,
      heapIdx,
      ...extra,
    });
    const cur = this.byPath.get(path);
    if (cur !== undefined) {
      if (score > cur.score || (score === cur.score && start < cur.start)) {
        const node = make(cur.heapIdx);
        this.heap[cur.heapIdx] = node;
        this.byPath.set(path, node);
        this.sift(cur.heapIdx);
      }
      return;
    }
    if (this.heap.length < this.limit) {
      const i = this.heap.length;
      const node = make(i);
      this.heap.push(node);
      this.byPath.set(path, node);
      this.sift(i);
      return;
    }
    const w = this.heap[0]!;
    if (
      score > w.score ||
      (score === w.score &&
        (start < w.start || (start === w.start && path < w.path)))
    ) {
      this.byPath.delete(w.path);
      const node = make(0);
      this.heap[0] = node;
      this.byPath.set(path, node);
      this.sift(0);
    }
  }

  sorted() {
    return this.heap.sort(cmpPending);
  }

  private sift(i: number) {
    const h = this.heap;
    const node = h[i]!;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (cmpPending(node, h[p]!) <= 0) break;
      (h[i] = h[p]!).heapIdx = i;
      i = p;
    }
    for (;;) {
      const l = (i << 1) + 1;
      if (l >= h.length) break;
      const r = l + 1;
      const w = r < h.length && cmpPending(h[r]!, h[l]!) > 0 ? r : l;
      if (cmpPending(h[w]!, node) <= 0) break;
      (h[i] = h[w]!).heapIdx = i;
      i = w;
    }
    (h[i] = node).heapIdx = i;
  }
}
