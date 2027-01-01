import {
  getAppSettings,
  getLatestCompletedThreadContextClearSequence,
  getLatestStoredConversationOutlineSequence,
  getLatestThreadSequence,
  getRootTurnInterruption,
  getThread,
  getUnfinishedAgentMessageText,
  listContextWindowUsageRows,
} from "@cloudroom/db";
import {
  threadEventItemTypeValues,
  threadEventTypeSchema,
  type AppSettings,
  type CompletedTurnDisplay,
  type ThreadEventItemType,
  type ThreadEventType,
} from "@cloudroom/domain";
import {
  computeTimelineRowDelta,
  publicApiRoutes,
  THREAD_EVENT_LIST_PAGE_SIZE,
  typedRoutes,
  type PublicApiSchema,
  type ThreadConversationOutlineResponse,
  type ThreadTimelineQuery,
} from "@cloudroom/server-contract";
import { extractThreadContextWindowUsage } from "@cloudroom/thread-view";
import { ApiError } from "../../errors.js";
import { cloudroom, isCloudThread } from "../../services/cloudroom/commands.js";
import { requirePublicThread } from "../../services/lib/entity-lookup.js";
import {
  parseBoundedPositiveOptionalInteger,
  parseInteger,
  parseOptionalInteger,
} from "../../services/lib/validation.js";
import { resolveProviderPlanCommand } from "../../services/providers/provider-plan-command.js";
import {
  buildThreadConversationOutlineFromJournal,
  buildThreadTimelineFromJournal,
  buildTimelineTurnSummaryDetailsFromJournal,
  extractJournalContextWindowUsage,
  listMergedThreadStoredEventRows,
} from "../../services/threads/history-timeline.js";
import {
  attachTimelineRowSenders,
  loadOutlineSenderTitles,
} from "../../services/threads/sender-threads.js";
import {
  findThreadEvent,
  formatStoredEventRows,
  getIdleTurnErrorText,
  getLastThreadOutput,
  getOpenTurnWarning,
  getTurnErrorText,
  listThreadEventRows,
} from "../../services/threads/thread-data.js";
import { createSlowThreadTimelineBuildLogger } from "../../services/threads/timeline-build-log.js";
import {
  buildThreadTimelineCacheKey,
  buildThreadTimelineParamsKey,
  createThreadTimelineCache,
} from "../../services/threads/timeline-cache.js";
import { forgetTimelineOrderingContext } from "../../services/threads/timeline-context-order.js";
import { createTimelineLatestRowsCache } from "../../services/threads/timeline-latest-rows-cache.js";
import { previewTimelineResponseOutputs } from "../../services/threads/timeline-output-preview.js";
import {
  DEFAULT_MAX_INLINE_OUTPUT_CHARS,
  truncateTimelineResponseOutputs,
} from "../../services/threads/timeline-output-truncation.js";
import type { ThreadTimelinePageRequest } from "../../services/threads/timeline-pagination.js";
import {
  forgetLatestTimelineSelections,
  hasTimelineSelectionMemoEntry,
} from "../../services/threads/timeline-selection-memo.js";
import {
  buildThreadConversationOutlineProjectionKey,
  buildThreadTimelineWithProfile,
  buildTimelineTurnSummaryDetails,
  loadThreadConversationOutline,
  THREAD_TIMELINE_DEFAULT_SEGMENT_LIMIT,
  THREAD_TIMELINE_SEGMENT_LIMIT_MAX,
  toThreadEventWithMeta,
} from "../../services/threads/timeline.js";
import type { AppDeps } from "../../types.js";

const OUTLINE_LRU_CAPACITY = 128;
const EVENT_WAIT_DEFAULT_MS = 30_000;
const EVENT_WAIT_MAX_MS = 60_000;

function providerDisplayNameFor(
  deps: Pick<AppDeps, "providerRegistry">,
  providerId: string,
): string | undefined {
  return deps.providerRegistry.get(providerId)?.info.displayName;
}

function completedTurnDisplayMode(settings: AppSettings): CompletedTurnDisplay {
  return settings.collapseFinishedTurns ? "collapse" : "flat";
}

function parseEventTypeFilter(
  raw: string | undefined,
): ThreadEventType[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return raw.split(",").map((entry) => {
    const checked = threadEventTypeSchema.safeParse(entry);
    if (!checked.success) {
      throw new ApiError(400, "invalid_request", "Invalid event type");
    }
    return checked.data;
  });
}

function parseEventItemKindFilter(
  raw: string | undefined,
): ThreadEventItemType[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return raw.split(",").map((entry) => {
    const matched = threadEventItemTypeValues.find((kind) => kind === entry);
    if (matched === undefined) {
      throw new ApiError(400, "invalid_request", "Invalid event item kind");
    }
    return matched;
  });
}

function parseTimelinePageRequest(
  query: ThreadTimelineQuery,
): ThreadTimelinePageRequest {
  const limit =
    parseOptionalInteger(query.segmentLimit, "segmentLimit") ??
    THREAD_TIMELINE_DEFAULT_SEGMENT_LIMIT;
  if (limit <= 0) {
    throw new ApiError(
      400,
      "invalid_request",
      "segmentLimit must be a positive integer",
    );
  }
  if (limit > THREAD_TIMELINE_SEGMENT_LIMIT_MAX) {
    throw new ApiError(
      400,
      "invalid_request",
      `segmentLimit must be less than or equal to ${THREAD_TIMELINE_SEGMENT_LIMIT_MAX}`,
    );
  }

  if (query.beforeAnchorSeq === undefined) {
    return { kind: "latest", segmentLimit: limit };
  }
  if (query.beforeAnchorId === undefined) {
    throw new ApiError(
      400,
      "invalid_request",
      "beforeAnchorSeq and beforeAnchorId must be provided together",
    );
  }
  return {
    beforeCursor: {
      anchorId: query.beforeAnchorId,
      anchorSeq: parseInteger(query.beforeAnchorSeq, "beforeAnchorSeq"),
    },
    kind: "older",
    segmentLimit: limit,
  };
}

function effectiveMaxSequence(
  deps: AppDeps,
  threadId: string,
): {
  hasJournal: boolean;
  maxSeq: number;
} {
  const hasJournal = Boolean(deps.historyStore?.hasHistory(threadId));
  const dbSeq = getLatestThreadSequence(deps.db, { threadId });
  const journalSeq = hasJournal
    ? deps.historyStore!.getMaxSequence(threadId)
    : 0;
  return { hasJournal, maxSeq: Math.max(dbSeq, journalSeq) };
}

class OutlineLruCache {
  private readonly entries = new Map<
    string,
    { items: ThreadConversationOutlineResponse["items"]; threadId: string }
  >();
  private readonly generationsByThread = new Map<string, number>();

  constructor(private readonly maxEntries: number) {}

  generationFor(threadId: string): number {
    return this.generationsByThread.get(threadId) ?? 0;
  }

  invalidateThread(threadId: string): void {
    this.generationsByThread.set(threadId, this.generationFor(threadId) + 1);
    for (const [key, record] of this.entries) {
      if (record.threadId === threadId) {
        this.entries.delete(key);
      }
    }
  }

  get(key: string): ThreadConversationOutlineResponse["items"] | undefined {
    const hit = this.entries.get(key);
    if (hit === undefined) {
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.items;
  }

  set(
    threadId: string,
    key: string,
    items: ThreadConversationOutlineResponse["items"],
  ): void {
    this.entries.delete(key);
    this.entries.set(key, { items, threadId });
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.entries.delete(oldestKey);
    }
  }
}

export function registerThreadTimelineDataRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  const endpoints = publicApiRoutes.threads;
  // CLI log and output have no screen subscription to load an unopened Cloud thread (#2551).
  async function loadCliHistory(id: string) {
    const thread = requirePublicThread(deps.db, id);
    if (isCloudThread(thread)) await cloudroom(deps).readMissingHistory(id);
  }
  const timelineCache = createThreadTimelineCache();
  const latestRowsCache = createTimelineLatestRowsCache();
  const outlineCache = new OutlineLruCache(OUTLINE_LRU_CAPACITY);
  const slowBuildLogger = createSlowThreadTimelineBuildLogger({
    logger: deps.logger,
  });

  let invalidationEpoch = 0;

  deps.hub.onChangedMessage((event) => {
    if (event.entity !== "thread") {
      return;
    }
    const mustPurge =
      event.changes.includes("history-rewritten") ||
      event.changes.includes("thread-deleted") ||
      (event.changes.includes("archived-changed") &&
        event.metadata?.archived === true);
    if (mustPurge) {
      invalidationEpoch += 1;
      forgetTimelineOrderingContext(deps.db, event.id);
      forgetLatestTimelineSelections(deps.db, event.id);
      timelineCache.invalidateThread(event.id);
      latestRowsCache.invalidateThread(event.id);
      outlineCache.invalidateThread(event.id);
      return;
    }

    if (event.changes.includes("status-changed")) {
      const reportedStatus = event.metadata?.statusChange?.status;
      const becameNonActive =
        reportedStatus !== undefined
          ? reportedStatus !== "active"
          : hasTimelineSelectionMemoEntry(deps.db, event.id) &&
            getThread(deps.db, event.id)?.status !== "active";
      if (becameNonActive) {
        forgetLatestTimelineSelections(deps.db, event.id);
      }
    }
  });

  router.get(endpoints.context, (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (deps.historyStore?.hasHistory(thread.id)) {
      return context.json({
        usage: extractJournalContextWindowUsage(
          deps.db,
          thread.id,
          deps.historyStore,
        ),
      });
    }

    const sequenceStart =
      getLatestCompletedThreadContextClearSequence(deps.db, {
        threadId: thread.id,
      }) ?? 0;
    const rows = listContextWindowUsageRows(deps.db, {
      sequenceStart,
      threadId: thread.id,
    });
    return context.json({
      usage: extractThreadContextWindowUsage(rows.map(toThreadEventWithMeta)),
    });
  });

  router.get(endpoints.timeline, async (context, query) => {
    if (context.req.header("user-agent") === "room-cli") await loadCliHistory(context.req.param("id"));
    const startEpoch = invalidationEpoch;
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const page = parseTimelinePageRequest(query);
    const includeNestedRows = query.includeNestedRows === "true";
    const summaryOnly = query.summaryOnly === "true";

    const settings = getAppSettings(deps.db);
    const providerDisplayName = providerDisplayNameFor(deps, thread.providerId);
    const includeDiagnosticOperations = settings.showDiagnosticEvents;
    const completedTurnDisplay = completedTurnDisplayMode(settings);
    const { hasJournal, maxSeq } = effectiveMaxSequence(deps, thread.id);
    const liveVersion = deps.liveStreamBuffer?.getVersion(thread.id) ?? 0;
    const eventBudget = deps.config.featureFlags.timelineWindowEventBudget;

    const keyArgs = {
      completedTurnDisplay,
      environmentId: thread.environmentId,
      includeDiagnosticOperations,
      includeNestedRows,
      page,
      providerDisplayName,
      status: thread.status,
      summaryOnly,
      threadId: thread.id,
    };

    const cachedSnapshot = timelineCache.getOrBuild(
      thread.id,
      buildThreadTimelineCacheKey({ ...keyArgs, liveVersion, maxSeq }),
      () => {
        const planCommand = resolveProviderPlanCommand(
          deps.providerRegistry,
          thread.providerId,
        );
        let built;
        if (hasJournal) {
          built = buildThreadTimelineFromJournal(
            deps.db,
            thread,
            deps.historyStore!,
            {
              completedTurnDisplay,
              eventBudget,
              includeDiagnosticOperations,
              includeNestedRows,
              page,
              planCommand,
              providerDisplayName,
              summaryOnly,
            },
            deps.liveStreamBuffer,
          );
        } else {
          const profiled = buildThreadTimelineWithProfile(deps.db, thread, {
            completedTurnDisplay,
            eventBudget,
            includeDiagnosticOperations,
            includeNestedRows,
            liveStreamBuffer: deps.liveStreamBuffer,
            maxInlineOutputChars: DEFAULT_MAX_INLINE_OUTPUT_CHARS,
            maxSeq,
            page,
            planCommand,
            providerDisplayName,
            summaryOnly,
          });
          slowBuildLogger.log({
            profile: profiled.profile,
            threadId: thread.id,
          });
          built = profiled.response;
        }
        const truncated = truncateTimelineResponseOutputs(
          built,
          DEFAULT_MAX_INLINE_OUTPUT_CHARS,
        );
        return includeNestedRows
          ? truncated
          : previewTimelineResponseOutputs(truncated);
      },
    );

    const hydratedRows = attachTimelineRowSenders(deps.db, cachedSnapshot.rows);
    const full =
      hydratedRows === cachedSnapshot.rows
        ? cachedSnapshot
        : { ...cachedSnapshot, rows: hydratedRows };

    const afterSequence = parseOptionalInteger(
      query.afterSequence,
      "afterSequence",
    );
    const paramsKey = buildThreadTimelineParamsKey(keyArgs);
    const baseline =
      afterSequence !== undefined && liveVersion === 0
        ? latestRowsCache.get(thread.id, paramsKey, afterSequence)
        : undefined;
    const delta =
      baseline !== undefined
        ? computeTimelineRowDelta(baseline.rows, full.rows)
        : undefined;

    if (liveVersion === 0 && startEpoch === invalidationEpoch) {
      latestRowsCache.set(thread.id, paramsKey, {
        maxSeq,
        rows: full.rows,
      });
    }

    return context.json(
      delta === undefined ? full : { ...full, delta, rows: [] },
    );
  });

  router.get(endpoints.conversationOutline, (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const { hasJournal, maxSeq } = effectiveMaxSequence(deps, thread.id);
    const outlineSequence = hasJournal
      ? maxSeq
      : getLatestStoredConversationOutlineSequence(deps.db, {
          threadId: thread.id,
        });
    const providerDisplayName = providerDisplayNameFor(deps, thread.providerId);
    const options = {
      completedTurnDisplay: completedTurnDisplayMode(getAppSettings(deps.db)),
      maxSeq,
      ...(providerDisplayName !== undefined ? { providerDisplayName } : {}),
    };

    const cacheKey = JSON.stringify([
      thread.id,
      outlineCache.generationFor(thread.id),
      buildThreadConversationOutlineProjectionKey(
        thread,
        outlineSequence,
        options,
      ),
    ]);
    const cachedItems = outlineCache.get(cacheKey);
    if (cachedItems !== undefined) {
      const senderTitles = loadOutlineSenderTitles(deps.db, cachedItems);
      return context.json({
        items: cachedItems,
        maxSeq,
        ...(senderTitles ? { senderTitles } : {}),
      });
    }

    const computed = hasJournal
      ? buildThreadConversationOutlineFromJournal(
          deps.db,
          thread,
          deps.historyStore!,
          options,
        )
      : loadThreadConversationOutline(deps.db, thread, {
          ...options,
          outlineSequence,
        });
    outlineCache.set(thread.id, cacheKey, computed.items);
    const senderTitles = loadOutlineSenderTitles(deps.db, computed.items);
    return context.json({
      ...computed,
      ...(senderTitles ? { senderTitles } : {}),
    });
  });

  router.get(endpoints.timelineTurnSummaryDetails, (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const settings = getAppSettings(deps.db);
    const args = {
      beforeCursor: query.beforeCursor,
      completedTurnDisplay: completedTurnDisplayMode(settings),
      includeDiagnosticOperations: settings.showDiagnosticEvents,
      providerDisplayName: providerDisplayNameFor(deps, thread.providerId),
      sourceSeqEnd: parseInteger(query.sourceSeqEnd, "sourceSeqEnd"),
      sourceSeqStart: parseInteger(query.sourceSeqStart, "sourceSeqStart"),
      turnId: query.turnId,
    };

    const details = deps.historyStore?.hasHistory(thread.id)
      ? buildTimelineTurnSummaryDetailsFromJournal(
          deps.db,
          thread,
          deps.historyStore,
          args,
        )
      : buildTimelineTurnSummaryDetails(deps.db, thread, args);

    const rowsWithSenders = attachTimelineRowSenders(deps.db, details.rows);
    return context.json(
      rowsWithSenders === details.rows
        ? details
        : { ...details, rows: rowsWithSenders },
    );
  });

  router.get(endpoints.output, async (context) => {
    if (context.req.header("user-agent") === "room-cli") await loadCliHistory(context.req.param("id"));
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    // Unfinished streaming reply not yet reflected in last finished output (#2451).
    const partialOutput =
      thread.status === "active"
        ? (deps.liveStreamBuffer?.getUnfinishedAgentMessageText(thread.id) ??
          getUnfinishedAgentMessageText(deps.db, thread.id))
        : null;
    // Busy thread's newest message may be progress rather than final output (#3025).
    const outputInProgress =
      thread.status !== "idle" && thread.status !== "error";

    // Surface terminal errors (#571, #390) and active stall/retry notices (#977, #1853).
    // Scans read why an idle one's last turn failed (#5181).
    let errorText: string | null = null;
    if (thread.status === "error") {
      errorText = getTurnErrorText(deps.db, thread.id);
    } else if (thread.status === "active") {
      errorText = getOpenTurnWarning(deps.db, thread.id);
    } else if (thread.status === "idle") {
      errorText = getIdleTurnErrorText(deps.db, thread.id);
    }

    return context.json({
      error: errorText,
      // Include recorded interruption details when the last turn stopped early (#1159).
      interruption: getRootTurnInterruption(deps.db, { threadId: thread.id }),
      output: getLastThreadOutput(
        deps.db,
        thread.id,
        undefined,
        false,
        deps.historyStore,
      ),
      ...(outputInProgress ? { outputInProgress } : {}),
      ...(partialOutput !== null ? { partialOutput } : {}),
    });
  });

  router.get(endpoints.events, async (context, query) => {
    const threadId = context.req.param("id");
    if (context.req.header("user-agent") === "room-cli") await loadCliHistory(threadId);
    requirePublicThread(deps.db, threadId);

    const eventQuery = {
      afterSeq: parseOptionalInteger(query.afterSeq, "afterSeq"),
      beforeSeq: parseOptionalInteger(query.beforeSeq, "beforeSeq"),
      compact: query.compact === "true",
      itemKinds: parseEventItemKindFilter(query.itemKinds),
      limit: parseBoundedPositiveOptionalInteger({
        defaultValue: THREAD_EVENT_LIST_PAGE_SIZE,
        max: THREAD_EVENT_LIST_PAGE_SIZE,
        name: "limit",
        value: query.limit,
      }),
      order: query.order,
      threadId,
      types: parseEventTypeFilter(query.types),
    };

    if (deps.historyStore?.hasHistory(threadId)) {
      const merged = listMergedThreadStoredEventRows(
        deps.db,
        deps.historyStore,
        eventQuery,
      );
      return context.json(
        formatStoredEventRows(deps.db, merged, eventQuery.compact),
      );
    }
    return context.json(listThreadEventRows(deps.db, eventQuery));
  });

  router.get(endpoints.eventWait, async (context, query) => {
    const threadId = context.req.param("id");
    requirePublicThread(deps.db, threadId);

    const afterSeq = parseOptionalInteger(query.afterSeq, "afterSeq");
    const waitMs = Math.min(
      parseOptionalInteger(query.waitMs, "waitMs") ?? EVENT_WAIT_DEFAULT_MS,
      EVENT_WAIT_MAX_MS,
    );
    const parsedType = threadEventTypeSchema.safeParse(query.type);
    if (!parsedType.success) {
      throw new ApiError(400, "invalid_request", "Invalid event type");
    }

    const checkMatch = () =>
      findThreadEvent(deps.db, { afterSeq, threadId, type: parsedType.data });

    const deadline = Date.now() + waitMs;
    let matched = checkMatch();
    while (!matched) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        break;
      }
      const waiter = deps.hub.registerThreadEventWaiter(threadId, remainingMs);
      matched = checkMatch();
      if (matched) {
        waiter.cancel();
        break;
      }
      await waiter.promise;
      matched = checkMatch();
    }

    if (!matched) {
      return new Response(null, { status: 204 });
    }
    return context.json(matched);
  });
}
