import { and, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { ThreadSearchSourceKind } from "@cloudroom/domain";
import { threadSearchSourceKindSchema } from "@cloudroom/domain";
import type { DbConnection } from "../connection.js";
import { readInBackground } from "../search/background-read.js";
import { environments, threads } from "../schema.js";
import { createConnectionObserverRegistry } from "./observer-registry.js";
import { getCachedStatement } from "./statement-cache.js";
import {
  mapThreadWithPendingInteractionState,
  nonDeletedThreads,
  threadWithPendingInteractionBaseQuery,
  type ThreadDb,
  type ThreadWithPendingInteractionState,
} from "./thread-queries.js";

export const THREAD_SEARCH_LIMIT_PER_GROUP_DEFAULT = 20;
export const THREAD_SEARCH_LIMIT_PER_GROUP_MAX = 50;

const MESSAGE_MATCHES_PER_THREAD = 1;
const QUERY_TOKEN_REGEX = /[\p{L}\p{N}_]+/gu;
const MAX_HIGHLIGHT_RANGES = 8;
const SNIPPET_MAX_CHARS = 160;
const SNIPPET_LEAD_CHARS = 40;
const SNIPPET_ELLIPSIS = "…";

const SELECT_THREAD_VISIBILITY_SQL =
  "SELECT visibility FROM threads WHERE id = ?";
const DELETE_SEGMENT_BY_ID_SQL =
  "DELETE FROM thread_search_segments WHERE id = ?";
const UPSERT_SEGMENT_SQL = `
  INSERT INTO thread_search_segments
    (id, thread_id, source_kind, source_key, source_seq, text, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    source_kind = excluded.source_kind,
    source_key = excluded.source_key,
    source_seq = excluded.source_seq,
    text = excluded.text,
    updated_at = excluded.updated_at
`;
const DELETE_SEGMENT_BY_THREAD_KEY_SQL =
  "DELETE FROM thread_search_segments WHERE thread_id = ? AND source_key = ?";

export interface ThreadSearchHighlightRange {
  start: number;
  end: number;
}

export interface ThreadSearchMatch {
  sourceKind: ThreadSearchSourceKind;
  text: string;
  highlightRanges: ThreadSearchHighlightRange[];
  sourceSeq: number | null;
}

export interface ThreadSearchResult {
  thread: ThreadWithPendingInteractionState;
  matches: ThreadSearchMatch[];
}

export interface ThreadSearchResultGroup {
  total: number;
  results: ThreadSearchResult[];
}

export interface ThreadSearchResults {
  active: ThreadSearchResultGroup;
  archived: ThreadSearchResultGroup;
}

export interface SearchThreadsWithPendingInteractionStateArgs {
  query: string;
  limitPerGroup: number;
  projectId?: string;
  hasParent?: boolean;
  hostId?: string;
  excludeCloud?: boolean;
  excludeOriginPluginId?: string;
}

export interface UpsertThreadTitleSearchSegmentsArgs {
  threadId: string;
  title: string | null;
  titleFallback: string | null;
  updatedAt?: number;
}

export interface UpsertThreadSearchSegmentInput {
  threadId: string;
  sourceKind: ThreadSearchSourceKind;
  sourceKey: string;
  sourceSeq: number | null;
  text: string;
  updatedAt?: number;
}

export interface UpsertThreadSearchSegmentsArgs {
  segments: readonly UpsertThreadSearchSegmentInput[];
  updatedAt?: number;
}

export interface ThreadSearchObserver {
  onDeleteSegment?(threadId: string, sourceKey: string): void;
  onDeleteThread(threadId: string): void;
  onUpsert(
    segments: readonly (UpsertThreadSearchSegmentInput & { updatedAt: number })[],
  ): void;
}

export interface HydrateExternalThreadSearchArgs {
  hasParent?: boolean;
  hostId?: string;
  excludeCloud?: boolean;
  excludeOriginPluginId?: string;
  limitPerGroup: number;
  projectId?: string;
  query: string;
  rows: readonly {
    isTitle: number;
    segmentRank: number;
    sourceKind: ThreadSearchSourceKind;
    sourceSeq: number | null;
    text: string;
    threadId: string;
  }[];
}

interface FtsTokenQuery {
  query: string;
  table: "thread_search_segments_fts";
}

interface RawSearchMatchRow {
  archived: number;
  segmentOrder: number;
  sourceKind: string;
  sourceSeq: number | null;
  text: string;
  threadId: string;
  threadOrder: number;
  total: number;
}

const searchObservers = createConnectionObserverRegistry<ThreadSearchObserver>();

export function registerThreadSearchObserver(
  db: DbConnection,
  observer: ThreadSearchObserver,
): () => void {
  return searchObservers.register(db, observer);
}

export function notifyThreadSearchObservers(
  db: ThreadDb,
  dispatch: (observer: ThreadSearchObserver) => void,
): void {
  searchObservers.notifyAfterCommit(db, dispatch);
}

function makeSegmentId(segment: {
  threadId: string;
  sourceKind: ThreadSearchSourceKind;
  sourceKey: string;
}): string {
  return `${segment.threadId}:${segment.sourceKind}:${segment.sourceKey}`;
}

export function upsertThreadSearchSegmentsWithVisibilityCache(
  db: ThreadDb,
  args: UpsertThreadSearchSegmentsArgs,
  visibleByThreadId: Map<string, boolean>,
): void {
  if (args.segments.length === 0) {
    return;
  }

  const defaultUpdatedAt = args.updatedAt ?? Date.now();
  const visibilityStmt = getCachedStatement<[string], { visibility: string }>(
    db,
    SELECT_THREAD_VISIBILITY_SQL,
  );
  const deleteStmt = getCachedStatement<[string]>(db, DELETE_SEGMENT_BY_ID_SQL);
  const upsertStmt = getCachedStatement<
    [string, string, string, string, number | null, string, number, number]
  >(db, UPSERT_SEGMENT_SQL);

  const mirrored: (UpsertThreadSearchSegmentInput & { updatedAt: number })[] = [];

  for (const segment of args.segments) {
    let isVisible = visibleByThreadId.get(segment.threadId);
    if (isVisible === undefined) {
      const row = visibilityStmt.get(segment.threadId);
      isVisible = row?.visibility !== "hidden";
      visibleByThreadId.set(segment.threadId, isVisible);
    }
    if (!isVisible) {
      continue;
    }

    const segmentId = makeSegmentId(segment);
    const trimmed = segment.text.trim();
    const updatedAt = segment.updatedAt ?? defaultUpdatedAt;

    if (trimmed.length === 0) {
      deleteStmt.run(segmentId);
    } else {
      upsertStmt.run(
        segmentId,
        segment.threadId,
        segment.sourceKind,
        segment.sourceKey,
        segment.sourceSeq,
        trimmed,
        updatedAt,
        updatedAt,
      );
    }

    mirrored.push({ ...segment, updatedAt });
  }

  if (mirrored.length > 0) {
    searchObservers.notifyAfterCommit(db, (observer) => {
      observer.onUpsert(mirrored);
    });
  }
}

export function upsertThreadSearchSegments(
  db: ThreadDb,
  args: UpsertThreadSearchSegmentsArgs,
): void {
  upsertThreadSearchSegmentsWithVisibilityCache(db, args, new Map());
}

export function deleteThreadSearchSegment(
  db: ThreadDb,
  threadId: string,
  sourceKey: string,
): void {
  getCachedStatement<[string, string]>(
    db,
    DELETE_SEGMENT_BY_THREAD_KEY_SQL,
  ).run(threadId, sourceKey);

  searchObservers.notifyAfterCommit(db, (observer) => {
    observer.onDeleteSegment?.(threadId, sourceKey);
  });
}

export function upsertThreadTitleSearchSegments(
  db: ThreadDb,
  args: UpsertThreadTitleSearchSegmentsArgs,
): void {
  upsertThreadSearchSegments(db, {
    updatedAt: args.updatedAt,
    segments: [
      {
        threadId: args.threadId,
        sourceKind: "title",
        sourceKey: "title",
        sourceSeq: null,
        text: args.title ?? "",
      },
      {
        threadId: args.threadId,
        sourceKind: "title_fallback",
        sourceKey: "title_fallback",
        sourceSeq: null,
        text: args.titleFallback ?? "",
      },
    ],
  });
}

function tokenizeQuery(query: string): string[] {
  const result: string[] = [];
  for (const match of query.matchAll(QUERY_TOKEN_REGEX)) {
    const token = match[0].trim();
    if (token.length > 0) {
      result.push(token);
    }
  }
  return result;
}

function buildUniqueFtsTokenQueries(tokens: readonly string[]): FtsTokenQuery[] {
  const deduped = new Map<string, FtsTokenQuery>();
  for (const token of tokens) {
    const query = `"${token.replaceAll('"', '""')}"*`;
    if (!deduped.has(query)) {
      deduped.set(query, { query, table: "thread_search_segments_fts" });
    }
  }
  return [...deduped.values()];
}

function foldSearchText(value: string): string {
  return value.normalize("NFD").replace(/\p{Mark}/gu, "").toLocaleLowerCase();
}

function buildFoldedIndexMap(source: string): {
  folded: string;
  starts: number[];
  ends: number[];
} {
  let folded = "";
  const starts: number[] = [];
  const ends: number[] = [];

  for (let offset = 0; offset < source.length; ) {
    const cp = source.codePointAt(offset);
    if (cp === undefined) {
      break;
    }
    const char = String.fromCodePoint(cp);
    const nextOffset = offset + char.length;
    const normalized = foldSearchText(char);
    for (let i = 0; i < normalized.length; i += 1) {
      folded += normalized[i];
      starts.push(offset);
      ends.push(nextOffset);
    }
    offset = nextOffset;
  }

  return { folded, starts, ends };
}

function computeHighlightRanges(
  text: string,
  tokens: readonly string[],
): ThreadSearchHighlightRange[] {
  const indexed = buildFoldedIndexMap(text);
  const foldedTokens = new Set<string>();
  for (const token of tokens) {
    const normalized = foldSearchText(token);
    if (normalized.length > 0) {
      foldedTokens.add(normalized);
    }
  }

  const rawRanges: ThreadSearchHighlightRange[] = [];
  for (const needle of foldedTokens) {
    let cursor = 0;
    while (cursor < indexed.folded.length) {
      const hit = indexed.folded.indexOf(needle, cursor);
      if (hit === -1) {
        break;
      }
      const hitEnd = hit + needle.length;
      rawRanges.push({
        start: indexed.starts[hit] ?? 0,
        end: indexed.ends[hitEnd - 1] ?? text.length,
      });
      cursor = hitEnd;
    }
  }

  rawRanges.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: ThreadSearchHighlightRange[] = [];
  for (const range of rawRanges) {
    const tail = merged.at(-1);
    if (!tail || range.start > tail.end) {
      merged.push({ start: range.start, end: range.end });
    } else if (range.end > tail.end) {
      tail.end = range.end;
    }
  }

  return merged.slice(0, MAX_HIGHLIGHT_RANGES);
}

function isLowSurrogateAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
}

function isHighSurrogateAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xd800 && code <= 0xdbff;
}

function buildExcerptWithHighlights(
  text: string,
  tokens: readonly string[],
): { text: string; highlightRanges: ThreadSearchHighlightRange[] } {
  const ranges = computeHighlightRanges(text, tokens);
  if (text.length <= SNIPPET_MAX_CHARS) {
    return { text, highlightRanges: ranges };
  }

  const anchor = ranges[0];
  const anchorStart = anchor?.start ?? 0;
  const anchorEnd = anchor?.end ?? 0;

  let start = Math.min(
    Math.max(0, anchorStart - SNIPPET_LEAD_CHARS),
    Math.max(0, text.length - SNIPPET_MAX_CHARS),
  );
  let end = Math.min(text.length, start + SNIPPET_MAX_CHARS);

  if (start > 0) {
    const wsOffset = text.slice(start, anchorStart).search(/\s/u);
    if (wsOffset !== -1) {
      start += wsOffset + 1;
    }
  }
  if (end < text.length) {
    const tailFloor = Math.max(anchorEnd, start);
    const tailWs = text.slice(tailFloor, end).search(/\s\S*$/u);
    if (tailWs > 0 && end - (tailFloor + tailWs) <= SNIPPET_LEAD_CHARS) {
      end = tailFloor + tailWs;
    }
  }

  if (start > 0 && start < text.length && isLowSurrogateAt(text, start)) {
    start += 1;
  }
  if (end > start && end < text.length && isHighSurrogateAt(text, end - 1)) {
    end -= 1;
  }

  const prefix = start > 0 ? SNIPPET_ELLIPSIS : "";
  const suffix = end < text.length ? SNIPPET_ELLIPSIS : "";

  const adjustedRanges: ThreadSearchHighlightRange[] = [];
  for (const range of ranges) {
    const clippedStart = Math.max(range.start, start) - start + prefix.length;
    const clippedEnd = Math.min(range.end, end) - start + prefix.length;
    if (clippedEnd > clippedStart) {
      adjustedRanges.push({ start: clippedStart, end: clippedEnd });
    }
  }

  return {
    text: `${prefix}${text.slice(start, end)}${suffix}`,
    highlightRanges: adjustedRanges,
  };
}

function formatSearchMatch(
  sourceKindRaw: string,
  text: string,
  sourceSeq: number | null,
  tokens: readonly string[],
): ThreadSearchMatch {
  const sourceKind = threadSearchSourceKindSchema.parse(sourceKindRaw);
  const isTitle = sourceKind === "title" || sourceKind === "title_fallback";
  const rendered = isTitle
    ? { text, highlightRanges: computeHighlightRanges(text, tokens) }
    : buildExcerptWithHighlights(text, tokens);

  return {
    sourceKind,
    text: rendered.text,
    highlightRanges: rendered.highlightRanges,
    sourceSeq,
  };
}

function rankedFtsQuery(
  args: {
    limitPerGroup: number;
    tokenQueries: readonly FtsTokenQuery[];
    projectId?: string;
    hasParent?: boolean;
    hostId?: string;
    excludeCloud?: boolean;
    excludeOriginPluginId?: string;
  },
): SQL {
  const tokenSelects = args.tokenQueries.map(
    (entry, idx) => sql`
      SELECT rowid AS segmentRowid, rank AS segmentRank, ${idx} AS tokenIndex
      FROM ${sql.identifier(entry.table)}
      WHERE ${sql.identifier(entry.table)} MATCH ${entry.query}
    `,
  );
  const isTitleExpr = sql`s.source_kind IN ('title', 'title_fallback')`;
  const projectFilter =
    args.projectId === undefined
      ? sql``
      : sql`AND t.project_id = ${args.projectId}`;
  const parentFilter =
    args.hasParent === undefined
      ? sql``
      : args.hasParent
        ? sql`AND t.parent_thread_id IS NOT NULL`
        : sql`AND t.parent_thread_id IS NULL`;
  const envJoin =
    args.hostId === undefined
      ? sql``
      : sql`JOIN environments AS e ON e.id = t.environment_id`;
  const hostFilter =
    args.hostId === undefined ? sql`` : sql`AND e.host_id = ${args.hostId}`;
  const cloudFilter =
    args.excludeCloud === true ? sql`AND t.execution_target != 'cloud'` : sql``;
  const pluginFilter =
    args.excludeOriginPluginId === undefined
      ? sql``
      : sql`AND (t.origin_plugin_id IS NULL OR t.origin_plugin_id != ${args.excludeOriginPluginId})`;

  return sql`
    WITH matched_segments AS MATERIALIZED (
      ${sql.join(tokenSelects, sql` UNION ALL `)}
    ),
    token_matches AS (
      SELECT
        s.thread_id AS threadId,
        matched_segments.tokenIndex AS tokenIndex,
        MIN(matched_segments.segmentRank) AS tokenRank,
        MAX(s.source_kind = CASE
          WHEN trim(COALESCE(t.title, ''), char(9) || char(10) || char(13) || ' ') = ''
          THEN 'title_fallback' ELSE 'title' END) AS titleMatch
      FROM matched_segments
      JOIN thread_search_segments AS s ON s.rowid = matched_segments.segmentRowid
      JOIN threads AS t ON t.id = s.thread_id
      GROUP BY s.thread_id, matched_segments.tokenIndex
    ),
    ranked_threads AS (
      SELECT
        token_matches.threadId AS threadId,
        MIN(token_matches.tokenRank) AS bestRank,
        MIN(token_matches.titleMatch) AS titleMatch,
        MAX(t.updated_at) AS threadUpdatedAt,
        MAX(t.archived_at IS NOT NULL) AS archived
      FROM token_matches
      JOIN threads AS t ON t.id = token_matches.threadId
      ${envJoin}
      WHERE t.deleted_at IS NULL
        AND t.visibility = 'visible'
        ${projectFilter}
        ${parentFilter}
        ${hostFilter}
        ${cloudFilter}
        ${pluginFilter}
      GROUP BY threadId
      HAVING COUNT(*) = ${args.tokenQueries.length}
    ),
    ordered_threads AS (
      SELECT
        threadId,
        archived,
        ROW_NUMBER() OVER (
          PARTITION BY archived
          ORDER BY titleMatch DESC, bestRank ASC, threadUpdatedAt DESC, threadId DESC
        ) AS threadOrder,
        COUNT(*) OVER (PARTITION BY archived) AS total
      FROM ranked_threads
    ),
    limited_threads AS (
      SELECT threadId, archived, threadOrder, total
      FROM ordered_threads
      WHERE threadOrder <= ${args.limitPerGroup}
    ),
    segment_ranks AS (
      SELECT segmentRowid, SUM(segmentRank) AS segmentRank
      FROM matched_segments
      GROUP BY segmentRowid
    ),
    ranked_segments AS (
      SELECT
        limited_threads.archived AS archived,
        limited_threads.threadOrder AS threadOrder,
        limited_threads.total AS total,
        ROW_NUMBER() OVER (
          PARTITION BY s.thread_id, ${isTitleExpr}
          ORDER BY
            segment_ranks.segmentRank ASC,
            COALESCE(s.source_seq, -1) ASC,
            s.id ASC
        ) AS segmentOrder,
        ${isTitleExpr} AS isTitle,
        s.source_kind AS sourceKind,
        s.source_seq AS sourceSeq,
        s.rowid AS segmentRowid,
        s.thread_id AS threadId
      FROM segment_ranks
      JOIN thread_search_segments AS s ON s.rowid = segment_ranks.segmentRowid
      JOIN limited_threads ON limited_threads.threadId = s.thread_id
    )
    SELECT
      archived,
      threadOrder,
      total,
      segmentOrder,
      sourceKind,
      sourceSeq,
      (SELECT text FROM thread_search_segments
       WHERE rowid = ranked_segments.segmentRowid) AS text,
      threadId
    FROM ranked_segments
    WHERE isTitle = 1
      OR segmentOrder <= ${MESSAGE_MATCHES_PER_THREAD}
    ORDER BY archived ASC, threadOrder ASC, isTitle DESC, segmentOrder ASC
  `;
}

function hydrateMatchGroup(
  db: DbConnection,
  rows: readonly RawSearchMatchRow[],
  tokens: readonly string[],
): ThreadSearchResultGroup {
  const first = rows[0];
  if (!first) {
    return { total: 0, results: [] };
  }

  const orderedThreadIds: string[] = [];
  const matchesByThread = new Map<string, ThreadSearchMatch[]>();

  for (const row of rows) {
    let list = matchesByThread.get(row.threadId);
    if (!list) {
      list = [];
      matchesByThread.set(row.threadId, list);
      orderedThreadIds.push(row.threadId);
    }
    list.push(formatSearchMatch(row.sourceKind, row.text, row.sourceSeq, tokens));
  }

  const hydratedThreads = threadWithPendingInteractionBaseQuery(db)
    .where(nonDeletedThreads(inArray(threads.id, orderedThreadIds)))
    .all()
    .map(mapThreadWithPendingInteractionState);

  const threadsById = new Map(hydratedThreads.map((row) => [row.id, row]));
  const results: ThreadSearchResult[] = [];
  for (const threadId of orderedThreadIds) {
    const thread = threadsById.get(threadId);
    const matches = matchesByThread.get(threadId);
    if (thread && matches) {
      results.push({ thread, matches });
    }
  }

  return { total: first.total, results };
}

export function hydrateThreadSearchFromExternalMatches(
  db: DbConnection,
  args: HydrateExternalThreadSearchArgs,
): ThreadSearchResults {
  const tokens = tokenizeQuery(args.query);
  if (tokens.length === 0 || args.rows.length === 0) {
    return {
      active: { total: 0, results: [] },
      archived: { total: 0, results: [] },
    };
  }

  const limitPerGroup = Math.min(
    Math.max(args.limitPerGroup, 1),
    THREAD_SEARCH_LIMIT_PER_GROUP_MAX,
  );

  const groupedByThread = new Map<
    string,
    {
      bestRank: number;
      rows: HydrateExternalThreadSearchArgs["rows"][number][];
    }
  >();

  for (const row of args.rows) {
    const existing = groupedByThread.get(row.threadId);
    if (existing) {
      existing.rows.push(row);
      if (row.segmentRank < existing.bestRank) {
        existing.bestRank = row.segmentRank;
      }
    } else {
      groupedByThread.set(row.threadId, {
        bestRank: row.segmentRank,
        rows: [row],
      });
    }
  }

  const candidateIds = [...groupedByThread.keys()];
  const liveCandidates = threadWithPendingInteractionBaseQuery(db)
    .where(
      and(
        nonDeletedThreads(inArray(threads.id, candidateIds)),
        eq(threads.visibility, "visible"),
        args.projectId !== undefined
          ? eq(threads.projectId, args.projectId)
          : undefined,
        args.hasParent === undefined
          ? undefined
          : args.hasParent
            ? isNotNull(threads.parentThreadId)
            : isNull(threads.parentThreadId),
        args.hostId !== undefined
          ? eq(environments.hostId, args.hostId)
          : undefined,
        args.excludeCloud === true
          ? ne(threads.executionTarget, "cloud")
          : undefined,
        args.excludeOriginPluginId !== undefined
          ? or(
              isNull(threads.originPluginId),
              ne(threads.originPluginId, args.excludeOriginPluginId),
            )
          : undefined,
      ),
    )
    .all()
    .map(mapThreadWithPendingInteractionState);

  const rankGroup = (
    subset: ThreadWithPendingInteractionState[],
  ): ThreadSearchResultGroup => {
    const scored = subset.map((thread) => {
      const bucket = groupedByThread.get(thread.id)!;
      const expectedTitleKind =
        thread.title && thread.title.trim().length > 0
          ? "title"
          : "title_fallback";
      const titleMatch = bucket.rows.some(
        (row) => row.sourceKind === expectedTitleKind,
      )
        ? 1
        : 0;
      return {
        thread,
        rows: bucket.rows,
        bestRank: bucket.bestRank,
        titleMatch,
      };
    });

    scored.sort(
      (a, b) =>
        b.titleMatch - a.titleMatch ||
        a.bestRank - b.bestRank ||
        b.thread.updatedAt - a.thread.updatedAt ||
        (a.thread.id < b.thread.id ? 1 : a.thread.id > b.thread.id ? -1 : 0),
    );

    const results: ThreadSearchResult[] = scored
      .slice(0, limitPerGroup)
      .map(({ thread, rows }) => ({
        thread,
        matches: rows.map((row) =>
          formatSearchMatch(row.sourceKind, row.text, row.sourceSeq, tokens),
        ),
      }));

    return { total: scored.length, results };
  };

  return {
    active: rankGroup(liveCandidates.filter((row) => row.archivedAt === null)),
    archived: rankGroup(
      liveCandidates.filter((row) => row.archivedAt !== null),
    ),
  };
}

function planThreadSearch(args: SearchThreadsWithPendingInteractionStateArgs) {
  const tokens = tokenizeQuery(args.query);
  const tokenQueries = buildUniqueFtsTokenQueries(tokens);
  const limitPerGroup = Math.min(
    Math.max(args.limitPerGroup, 1),
    THREAD_SEARCH_LIMIT_PER_GROUP_MAX,
  );
  return {
    query:
      tokenQueries.length === 0
        ? null
        : rankedFtsQuery({ ...args, limitPerGroup, tokenQueries }),
    tokens,
  };
}

function groupSearchRows(
  db: DbConnection,
  rows: readonly RawSearchMatchRow[],
  tokens: readonly string[],
): ThreadSearchResults {
  const group = (archived: number) =>
    hydrateMatchGroup(
      db,
      rows.filter((row) => row.archived === archived),
      tokens,
    );
  return { active: group(0), archived: group(1) };
}

export function searchThreadsWithPendingInteractionState(
  db: DbConnection,
  args: SearchThreadsWithPendingInteractionStateArgs,
): ThreadSearchResults {
  const { query, tokens } = planThreadSearch(args);
  return groupSearchRows(db, query ? db.all(query) : [], tokens);
}

/** The same search on a background thread, so a slow one never freezes the server. */
export async function searchThreadsInBackground(
  db: DbConnection,
  args: SearchThreadsWithPendingInteractionStateArgs,
  signal?: AbortSignal,
): Promise<ThreadSearchResults> {
  const { query, tokens } = planThreadSearch(args);
  return groupSearchRows(
    db,
    query ? await readInBackground(db, query, signal) : [],
    tokens,
  );
}
