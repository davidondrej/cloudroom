import { previewMessageFork } from "../../services/cloudroom/fork.js";
import { cloudroom, isCloudThread } from "../../services/cloudroom/commands.js";
import {
  cloudFile,
  cloudFilesExist,
} from "../../services/cloudroom/teleport-local.js";
import { extractThreadContextWindowUsage } from "@cloudroom/thread-view";
import { lookupMimeType } from "@cloudroom/config/mime-types";
import { forgetTimelineOrderingContext } from "../../services/threads/timeline-context-order.js";
import path from "node:path";
import {
  getAppSettings,
  getThread,
  getThreadPluginMetadata,
  patchThreadPluginMetadata,
  getLatestCompletedThreadContextClearSequence,
  listContextWindowUsageRows,
  getLatestThreadSequence,
  getLatestStoredConversationOutlineSequence,
  listQueuedThreadMessages,
  getRootTurnInterruption,
  getUnfinishedAgentMessageText,
} from "@cloudroom/db";
import type { Hono } from "hono";
import {
  LEGACY_CHAT_FILE_COPIES_FOLDER,
  PROMPT_HISTORY_ENTRY_LIMIT,
  threadEventItemTypeValues,
  threadEventTypeSchema,
  type AppSettings,
  type CompletedTurnDisplay,
  type ThreadEventItemType,
  type ThreadEventType,
} from "@cloudroom/domain";
import {
  publicApiRoutes,
  THREAD_EVENT_LIST_PAGE_SIZE,
  typedRoutes,
  type PublicApiSchema,
  type ThreadConversationOutlineResponse,
  type ThreadTimelineQuery,
} from "@cloudroom/server-contract";
import type {
  AppDeps,
  LoggedWorkSessionDeps,
  WorkSessionDeps,
} from "../../types.js";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import {
  requireEnvironment,
  requirePublicThread,
  requireReadyEnvironment,
} from "../../services/lib/entity-lookup.js";
import {
  threadEnvironmentUnavailableDetails,
  throwThreadEnvironmentUnavailable,
} from "../../services/lib/lifecycle-api-errors.js";
import { callHostRetryableOnlineRpc } from "../../services/hosts/online-rpc.js";
import {
  createDaemonFileContentResponse,
  remapDaemonFileRouteError,
  setUntrustedFileHeaders,
  type DaemonFileReadResult,
  serveDaemonFileContent,
} from "../../services/hosts/daemon-file-response.js";
import {
  listChatFileCopies,
  requireThreadStoragePath,
} from "../../services/threads/thread-storage.js";
import { toListedThreadQueuedMessages } from "../../services/threads/thread-queued-messages.js";
import {
  attachTimelineRowSenders,
  loadOutlineSenderTitles,
} from "../../services/threads/sender-threads.js";
import {
  toThreadEventWithMeta,
  buildThreadConversationOutlineProjectionKey,
  buildThreadTimelineWithProfile,
  buildTimelineTurnSummaryDetails,
  loadThreadConversationOutline,
  THREAD_TIMELINE_DEFAULT_SEGMENT_LIMIT,
  THREAD_TIMELINE_SEGMENT_LIMIT_MAX,
} from "../../services/threads/timeline.js";
import type {
  ThreadTimelinePageKind,
  ThreadTimelinePageRequest,
} from "../../services/threads/timeline-pagination.js";
import { createSlowThreadTimelineBuildLogger } from "../../services/threads/timeline-build-log.js";
import {
  buildThreadTimelineCacheKey,
  buildThreadTimelineParamsKey,
  createThreadTimelineCache,
} from "../../services/threads/timeline-cache.js";
import { createTimelineLatestRowsCache } from "../../services/threads/timeline-latest-rows-cache.js";
import {
  forgetLatestTimelineSelections,
  hasTimelineSelectionMemoEntry,
} from "../../services/threads/timeline-selection-memo.js";
import {
  DEFAULT_MAX_INLINE_OUTPUT_CHARS,
  truncateTimelineResponseOutputs,
} from "../../services/threads/timeline-output-truncation.js";
import { previewTimelineResponseOutputs } from "../../services/threads/timeline-output-preview.js";
import { computeTimelineRowDelta } from "@cloudroom/server-contract";
import {
  buildThreadConversationOutlineFromJournal,
  buildThreadTimelineFromJournal,
  buildTimelineTurnSummaryDetailsFromJournal,
  extractJournalContextWindowUsage,
  listMergedThreadStoredEventRows,
} from "../../services/threads/history-timeline.js";
import {
  findThreadEvent,
  formatStoredEventRows,
  getLastThreadOutput,
  getOpenTurnWarning,
  getTurnErrorText,
  listThreadEventRows,
} from "../../services/threads/thread-data.js";
import {
  listCloudThreadPromptHistory,
  listThreadPromptHistory,
} from "../../services/prompt-history.js";
import { tryResolveExistingThreadExecutionPlan } from "../../services/threads/thread-execution-plan.js";
import {
  parseBoundedPositiveOptionalInteger,
  parseInteger,
  parseOptionalInteger,
} from "../../services/lib/validation.js";
import { resolveProviderPlanCommand } from "../../services/providers/provider-plan-command.js";
import { parsePathKindInclusion } from "../path-list-inclusion.js";
import {
  DEFAULT_PATH_LIST_EXCLUDE_NAMES,
  THREAD_STORAGE_PATH_LIST_INCLUDE_HIDDEN,
} from "../path-list-policy.js";
import { parseFileListLimit } from "../file-list-query.js";
import { parseSafeRelativeRoutePath } from "../relative-route-path.js";

function resolveThreadProviderDisplayName(
  deps: Pick<AppDeps, "providerRegistry">,
  providerId: string,
): string | undefined {
  return deps.providerRegistry.get(providerId)?.info.displayName;
}

function resolveThreadCompletedTurnDisplay(
  settings: AppSettings,
): CompletedTurnDisplay {
  return settings.collapseFinishedTurns ? "collapse" : "flat";
}

function validateFilePath(filePath: string): void {
  if (
    filePath.startsWith("/") ||
    filePath.split("/").includes("..") ||
    filePath.split("\\").includes("..")
  ) {
    throw new ApiError(400, "invalid_request", "Invalid file path");
  }
}

interface ThreadStorageTarget {
  hostId: string;
  storagePath: string;
}

interface RequireThreadStorageTargetArgs {
  threadId: string;
}

const RAW_FILE_NO_STORE_CACHE_CONTROL = "no-store";
const RAW_FILE_HTML_CONTENT_TYPE = "text/html; charset=utf-8";
const RAW_FILE_CONTENT_TYPE_OPTIONS = "nosniff";
const HTML_PREVIEW_MAX_BYTES = 5 * 1024 * 1024;
const GENERIC_HTML_PREVIEW_CSP = "sandbox allow-scripts";

function parseThreadEventTypes(
  value: string | undefined,
): ThreadEventType[] | undefined {
  if (value === undefined) return undefined;
  return value.split(",").map((type) => {
    const parsed = threadEventTypeSchema.safeParse(type);
    if (!parsed.success) {
      throw new ApiError(400, "invalid_request", "Invalid event type");
    }
    return parsed.data;
  });
}

function parseThreadEventItemKinds(
  value: string | undefined,
): ThreadEventItemType[] | undefined {
  if (value === undefined) return undefined;
  return value.split(",").map((kind) => {
    const known = threadEventItemTypeValues.find((type) => type === kind);
    if (known === undefined) {
      throw new ApiError(400, "invalid_request", "Invalid event item kind");
    }
    return known;
  });
}

function parseThreadTimelineSegmentLimit(
  defaultLimit: number,
  rawLimit: string | undefined,
): number {
  const limit = parseOptionalInteger(rawLimit, "segmentLimit") ?? defaultLimit;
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
  return limit;
}

function parseThreadTimelinePage(
  query: ThreadTimelineQuery,
): ThreadTimelinePageRequest {
  const hasBeforeAnchorSeq = query.beforeAnchorSeq !== undefined;
  const kind: ThreadTimelinePageKind = hasBeforeAnchorSeq ? "older" : "latest";
  const segmentLimit = parseThreadTimelineSegmentLimit(
    THREAD_TIMELINE_DEFAULT_SEGMENT_LIMIT,
    query.segmentLimit,
  );

  if (kind === "latest") {
    return {
      kind,
      segmentLimit,
    };
  }

  if (
    query.beforeAnchorSeq === undefined ||
    query.beforeAnchorId === undefined
  ) {
    throw new ApiError(
      400,
      "invalid_request",
      "beforeAnchorSeq and beforeAnchorId must be provided together",
    );
  }

  return {
    beforeCursor: {
      anchorSeq: parseInteger(query.beforeAnchorSeq, "beforeAnchorSeq"),
      anchorId: query.beforeAnchorId,
    },
    kind,
    segmentLimit,
  };
}

async function requireThreadStorageTarget(
  deps: WorkSessionDeps,
  args: RequireThreadStorageTargetArgs,
): Promise<ThreadStorageTarget> {
  const thread = requirePublicThread(deps.db, args.threadId);
  if (!thread.environmentId) {
    throwThreadEnvironmentUnavailable(
      threadEnvironmentUnavailableDetails("never_attached", null),
    );
  }
  const environment = requireEnvironment(deps.db, thread.environmentId);
  return {
    hostId: environment.hostId,
    storagePath: await requireThreadStoragePath(deps, {
      hostId: environment.hostId,
      threadId: thread.id,
    }),
  };
}

function isHtmlPreviewPath(relativePath: string): boolean {
  return relativePath.toLowerCase().endsWith(".html");
}

function assertHtmlPreviewSize(relativePath: string, sizeBytes: number): void {
  if (isHtmlPreviewPath(relativePath) && sizeBytes > HTML_PREVIEW_MAX_BYTES) {
    throw new ApiError(
      413,
      "file_too_large",
      "HTML preview exceeds the 5 MB limit",
      false,
    );
  }
}

function createRawFilePreviewResponse(
  result: DaemonFileReadResult,
  relativePath: string,
  ifNoneMatch: string | undefined,
): Response {
  assertHtmlPreviewSize(relativePath, result.sizeBytes);
  const headers = new Headers({
    "x-content-type-options": RAW_FILE_CONTENT_TYPE_OPTIONS,
  });
  const isHtml = isHtmlPreviewPath(relativePath);
  if (isHtml) {
    headers.set("cache-control", RAW_FILE_NO_STORE_CACHE_CONTROL);
    headers.set("content-security-policy", GENERIC_HTML_PREVIEW_CSP);
    headers.set("content-type", RAW_FILE_HTML_CONTENT_TYPE);
  }
  return createDaemonFileContentResponse(result, {
    headers,
    ifNoneMatch: isHtml ? undefined : ifNoneMatch,
  });
}

async function serveThreadStorageRawFile(
  deps: LoggedWorkSessionDeps,
  threadId: string,
  rawPath: string,
  headers: {
    ifNoneMatch?: string;
    ifRange?: string;
    range?: string;
  },
): Promise<Response> {
  const filePath = parseSafeRelativeRoutePath(rawPath);
  const target = await requireThreadStorageTarget(deps, { threadId });
  const isHtml = isHtmlPreviewPath(filePath.relativePath);

  return serveDaemonFileContent(
    deps,
    {
      hostId: target.hostId,
      ...(!isHtml ? { ifNoneMatch: headers.ifNoneMatch } : {}),
      path: path.join(target.storagePath, filePath.relativePath),
      rootPath: target.storagePath,
    },
    (result) =>
      createRawFilePreviewResponse(
        result,
        filePath.relativePath,
        headers.ifNoneMatch,
      ),
    isHtml
      ? undefined
      : { directLocal: { ifRange: headers.ifRange, range: headers.range } },
  );
}

async function serveThreadWorktreeRawFile(
  deps: LoggedWorkSessionDeps,
  threadId: string,
  rawPath: string,
  headers: {
    ifNoneMatch?: string;
    ifRange?: string;
    range?: string;
  },
): Promise<Response> {
  const filePath = parseSafeRelativeRoutePath(rawPath);
  const thread = requirePublicThread(deps.db, threadId);
  if (!thread.environmentId) {
    throw new ApiError(409, "invalid_request", "Thread has no environment");
  }
  const environment = requireReadyEnvironment(deps.db, thread.environmentId);
  const isHtml = isHtmlPreviewPath(filePath.relativePath);

  return serveDaemonFileContent(
    deps,
    {
      hostId: environment.hostId,
      ...(!isHtml ? { ifNoneMatch: headers.ifNoneMatch } : {}),
      path: path.join(environment.path, filePath.relativePath),
      rootPath: environment.path,
    },
    (result) =>
      createRawFilePreviewResponse(
        result,
        filePath.relativePath,
        headers.ifNoneMatch,
      ),
    isHtml
      ? undefined
      : { directLocal: { ifRange: headers.ifRange, range: headers.range } },
  );
}

export function registerThreadDataRoutes(app: Hono, deps: AppDeps): void {
  const { get, patch, post } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (msg) => new ApiError(400, "invalid_request", msg),
  });
  const routes = publicApiRoutes.threads;
  const timelineCache = createThreadTimelineCache();
  const timelineLatestRowsCache = createTimelineLatestRowsCache();
  let timelineInvalidationEpoch = 0;
  deps.hub.onChangedMessage((message) => {
    if (message.entity !== "thread") {
      return;
    }
    const shouldEvict =
      message.changes.includes("history-rewritten") ||
      message.changes.includes("thread-deleted") ||
      (message.changes.includes("archived-changed") &&
        message.metadata?.archived === true);
    if (shouldEvict) {
      timelineInvalidationEpoch += 1;
      forgetTimelineOrderingContext(deps.db, message.id);
      forgetLatestTimelineSelections(deps.db, message.id);
      timelineCache.invalidateThread(message.id);
      timelineLatestRowsCache.invalidateThread(message.id);
      return;
    }
    if (message.changes.includes("status-changed")) {
      const status = message.metadata?.statusChange?.status;
      if (
        status !== undefined
          ? status !== "active"
          : hasTimelineSelectionMemoEntry(deps.db, message.id) &&
            getThread(deps.db, message.id)?.status !== "active"
      ) {
        forgetLatestTimelineSelections(deps.db, message.id);
      }
    }
  });
  const slowTimelineBuildLogger = createSlowThreadTimelineBuildLogger({
    logger: deps.logger,
  });
  const conversationOutlineCache = new Map<
    string,
    ThreadConversationOutlineResponse["items"]
  >();
  const CONVERSATION_OUTLINE_CACHE_MAX_ENTRIES = 128;

  get(routes.pluginMetadata.get, (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const { metadata, corrupt } = getThreadPluginMetadata(
      deps.db,
      thread.id,
      query.pluginId,
    );
    if (corrupt) {
      deps.logger.warn(
        `Ignoring corrupt plugin metadata for thread ${thread.id}, plugin ${query.pluginId}`,
      );
    }
    return context.json(metadata);
  });

  patch(routes.pluginMetadata.update, (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const result = patchThreadPluginMetadata(deps.db, {
      threadId: thread.id,
      pluginId: payload.pluginId,
      set: payload.set ?? {},
      remove: payload.remove ?? [],
    });
    if (!result.ok) {
      throw new ApiError(
        413,
        "invalid_request",
        "pluginMetadata exceeds 256 KiB",
      );
    }
    if (result.replacedCorrupt) {
      deps.logger.warn(
        `Replaced corrupt plugin metadata for thread ${thread.id}, plugin ${payload.pluginId}`,
      );
    }
    return context.json(result.metadata);
  });

  get(routes.context, (context) => {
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
      threadId: thread.id,
      sequenceStart,
    });
    return context.json({
      usage: extractThreadContextWindowUsage(rows.map(toThreadEventWithMeta)),
    });
  });

  get(routes.timeline, (context, query) => {
    const readEpoch = timelineInvalidationEpoch;
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const page = parseThreadTimelinePage(query);
    const includeNestedRows = query.includeNestedRows === "true";
    const summaryOnly = query.summaryOnly === "true";

    const providerDisplayName = resolveThreadProviderDisplayName(
      deps,
      thread.providerId,
    );
    const settings = getAppSettings(deps.db);
    const includeDiagnosticOperations = settings.showDiagnosticEvents;
    const completedTurnDisplay = resolveThreadCompletedTurnDisplay(settings);
    const hasJournal = Boolean(deps.historyStore?.hasHistory(thread.id));
    const maxSeq = Math.max(
      getLatestThreadSequence(deps.db, { threadId: thread.id }),
      hasJournal ? deps.historyStore!.getMaxSequence(thread.id) : 0,
    );
    const liveVersion = deps.liveStreamBuffer?.getVersion(thread.id) ?? 0;
    const eventBudget = deps.config.featureFlags.timelineWindowEventBudget;
    const keyArgs = {
      threadId: thread.id,
      status: thread.status,
      environmentId: thread.environmentId,
      providerDisplayName,
      page,
      includeNestedRows,
      summaryOnly,
      includeDiagnosticOperations,
      completedTurnDisplay,
    };
    const cachedFull = timelineCache.getOrBuild(
      thread.id,
      buildThreadTimelineCacheKey({ ...keyArgs, liveVersion, maxSeq }),
      () => {
        const planCommand = resolveProviderPlanCommand(
          deps.providerRegistry,
          thread.providerId,
        );
        const response = hasJournal
          ? buildThreadTimelineFromJournal(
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
            )
          : (() => {
              const built = buildThreadTimelineWithProfile(deps.db, thread, {
                completedTurnDisplay,
                eventBudget,
                includeDiagnosticOperations,
                includeNestedRows,
                liveStreamBuffer: deps.liveStreamBuffer,
                maxInlineOutputChars: DEFAULT_MAX_INLINE_OUTPUT_CHARS,
                maxSeq,
                page,
                providerDisplayName,
                planCommand,
                summaryOnly,
              });
              slowTimelineBuildLogger.log({
                profile: built.profile,
                threadId: thread.id,
              });
              return built.response;
            })();
        const truncated = truncateTimelineResponseOutputs(
          response,
          DEFAULT_MAX_INLINE_OUTPUT_CHARS,
        );
        return includeNestedRows
          ? truncated
          : previewTimelineResponseOutputs(truncated);
      },
    );
    const hydratedRows = attachTimelineRowSenders(deps.db, cachedFull.rows);
    const full =
      hydratedRows === cachedFull.rows
        ? cachedFull
        : { ...cachedFull, rows: hydratedRows };

    const afterSequence = parseOptionalInteger(
      query.afterSequence,
      "afterSequence",
    );
    const paramsKey = buildThreadTimelineParamsKey(keyArgs);
    const previous =
      afterSequence === undefined || liveVersion > 0
        ? undefined
        : timelineLatestRowsCache.get(thread.id, paramsKey, afterSequence);
    const delta =
      previous === undefined
        ? undefined
        : computeTimelineRowDelta(previous.rows, full.rows);
    if (liveVersion === 0 && readEpoch === timelineInvalidationEpoch) {
      timelineLatestRowsCache.set(thread.id, paramsKey, {
        maxSeq,
        rows: full.rows,
      });
    }

    return context.json(
      delta === undefined ? full : { ...full, rows: [], delta },
    );
  });

  get(routes.conversationOutline, (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));

    const hasJournal = Boolean(deps.historyStore?.hasHistory(thread.id));
    const maxSeq = Math.max(
      getLatestThreadSequence(deps.db, { threadId: thread.id }),
      hasJournal ? deps.historyStore!.getMaxSequence(thread.id) : 0,
    );
    const outlineSequence = hasJournal
      ? maxSeq
      : getLatestStoredConversationOutlineSequence(deps.db, {
          threadId: thread.id,
        });
    const providerDisplayName = resolveThreadProviderDisplayName(
      deps,
      thread.providerId,
    );
    const outlineOptions = {
      completedTurnDisplay: resolveThreadCompletedTurnDisplay(
        getAppSettings(deps.db),
      ),
      maxSeq,
      ...(providerDisplayName === undefined ? {} : { providerDisplayName }),
    };
    const cacheKey = JSON.stringify([
      thread.id,
      buildThreadConversationOutlineProjectionKey(
        thread,
        outlineSequence,
        outlineOptions,
      ),
    ]);
    const cached = conversationOutlineCache.get(cacheKey);
    if (cached !== undefined) {
      conversationOutlineCache.delete(cacheKey);
      conversationOutlineCache.set(cacheKey, cached);
      const senderTitles = loadOutlineSenderTitles(deps.db, cached);
      return context.json({
        items: cached,
        maxSeq,
        ...(senderTitles ? { senderTitles } : {}),
      });
    }
    const response = hasJournal
      ? buildThreadConversationOutlineFromJournal(
          deps.db,
          thread,
          deps.historyStore!,
          outlineOptions,
        )
      : loadThreadConversationOutline(deps.db, thread, {
          ...outlineOptions,
          outlineSequence,
        });
    conversationOutlineCache.set(cacheKey, response.items);
    while (
      conversationOutlineCache.size > CONVERSATION_OUTLINE_CACHE_MAX_ENTRIES
    ) {
      const oldest = conversationOutlineCache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      conversationOutlineCache.delete(oldest);
    }
    const senderTitles = loadOutlineSenderTitles(deps.db, response.items);
    return context.json({
      ...response,
      ...(senderTitles ? { senderTitles } : {}),
    });
  });

  get(routes.timelineTurnSummaryDetails, (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const settings = getAppSettings(deps.db);
    const detailArgs = {
      beforeCursor: query.beforeCursor,
      completedTurnDisplay: resolveThreadCompletedTurnDisplay(settings),
      includeDiagnosticOperations: settings.showDiagnosticEvents,
      providerDisplayName: resolveThreadProviderDisplayName(
        deps,
        thread.providerId,
      ),
      turnId: query.turnId,
      sourceSeqStart: parseInteger(query.sourceSeqStart, "sourceSeqStart"),
      sourceSeqEnd: parseInteger(query.sourceSeqEnd, "sourceSeqEnd"),
    };
    const details = deps.historyStore?.hasHistory(thread.id)
      ? buildTimelineTurnSummaryDetailsFromJournal(
          deps.db,
          thread,
          deps.historyStore,
          detailArgs,
        )
      : buildTimelineTurnSummaryDetails(deps.db, thread, detailArgs);
    const hydratedRows = attachTimelineRowSenders(deps.db, details.rows);
    return context.json(
      hydratedRows === details.rows ? details : { ...details, rows: hydratedRows },
    );
  });

  get(routes.output, (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    // A newer reply still being written, which `output` (the last finished one) doesn't include yet (#2451).
    const partialOutput =
      thread.status === "active"
        ? (deps.liveStreamBuffer?.getUnfinishedAgentMessageText(thread.id) ??
          getUnfinishedAgentMessageText(deps.db, thread.id))
        : null;
    // A busy thread's newest message may be progress, not a final answer (#3025).
    const outputInProgress = thread.status !== "idle" && thread.status !== "error";
    return context.json({
      output: getLastThreadOutput(
        deps.db,
        thread.id,
        undefined,
        false,
        deps.historyStore,
      ),
      ...(outputInProgress ? { outputInProgress } : {}),
      ...(partialOutput === null ? {} : { partialOutput }),
      // `thread show` reports why a thread failed (feedback #571, #390), or
      // that an active one may be stalled (#977) or is retrying (#1853).
      error:
        thread.status === "error"
          ? getTurnErrorText(deps.db, thread.id)
          : thread.status === "active"
            ? getOpenTurnWarning(deps.db, thread.id)
            : null,
      // The recorded stop, when the last turn was interrupted (#1159).
      interruption: getRootTurnInterruption(deps.db, { threadId: thread.id }),
    });
  });

  get(routes.queuedMessages, (context) => {
    const threadId = context.req.param("id");
    const thread = requirePublicThread(deps.db, threadId);
    if (isCloudThread(thread))
      return context.json(cloudroom(deps).queue(threadId, thread.providerId));
    return context.json(
      toListedThreadQueuedMessages(
        deps.db,
        listQueuedThreadMessages(deps.db, threadId),
      ),
    );
  });

  get(routes.promptHistory, (context, query) => {
    const threadId = context.req.param("id");
    const thread = requirePublicThread(deps.db, threadId);
    const limit = parseBoundedPositiveOptionalInteger({
      defaultValue: PROMPT_HISTORY_ENTRY_LIMIT,
      max: PROMPT_HISTORY_ENTRY_LIMIT,
      name: "limit",
      value: query.limit,
    });

    if (isCloudThread(thread)) {
      return context.json(
        listCloudThreadPromptHistory(deps, {
          threadId,
          limit,
          queuedMessages: cloudroom(deps).queue(threadId, thread.providerId),
        }),
      );
    }

    return context.json(
      listThreadPromptHistory(deps, {
        threadId,
        limit,
      }),
    );
  });

  get(routes.events, (context, query) => {
    const threadId = context.req.param("id");
    requirePublicThread(deps.db, threadId);
    const eventQuery = {
      threadId,
      afterSeq: parseOptionalInteger(query.afterSeq, "afterSeq"),
      beforeSeq: parseOptionalInteger(query.beforeSeq, "beforeSeq"),
      limit: parseBoundedPositiveOptionalInteger({
        defaultValue: THREAD_EVENT_LIST_PAGE_SIZE,
        max: THREAD_EVENT_LIST_PAGE_SIZE,
        name: "limit",
        value: query.limit,
      }),
      order: query.order,
      types: parseThreadEventTypes(query.types),
      itemKinds: parseThreadEventItemKinds(query.itemKinds),
      compact: query.compact === "true",
    };
    if (deps.historyStore?.hasHistory(threadId)) {
      const mergedRows = listMergedThreadStoredEventRows(
        deps.db,
        deps.historyStore,
        eventQuery,
      );
      return context.json(
        formatStoredEventRows(deps.db, mergedRows, eventQuery.compact),
      );
    }
    return context.json(listThreadEventRows(deps.db, eventQuery));
  });

  get(routes.eventWait, async (context, query) => {
    const threadId = context.req.param("id");
    requirePublicThread(deps.db, threadId);

    const afterSeq = parseOptionalInteger(query.afterSeq, "afterSeq");
    const waitMs = Math.min(
      parseOptionalInteger(query.waitMs, "waitMs") ?? 30_000,
      60_000,
    );
    const parsedEventType = threadEventTypeSchema.safeParse(query.type);
    if (!parsedEventType.success) {
      throw new ApiError(400, "invalid_request", "Invalid event type");
    }
    const eventType = parsedEventType.data;

    const findMatch = () =>
      findThreadEvent(deps.db, { threadId, type: eventType, afterSeq });

    const deadline = Date.now() + waitMs;
    let match = findMatch();
    while (!match) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const waiter = deps.hub.registerThreadEventWaiter(threadId, remaining);
      match = findMatch();
      if (match) {
        waiter.cancel();
        break;
      }
      await waiter.promise;
      match = findMatch();
    }

    if (!match) {
      return new Response(null, { status: 204 });
    }

    return context.json(match);
  });

  get(routes.messageForkPoint, async (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const sequence = Number(context.req.param("sequence"));
    if (!Number.isSafeInteger(sequence) || sequence < 1) throw new ApiError(400, "invalid_request", "Invalid fork sequence.");
    return context.json(await previewMessageFork(deps, thread, sequence));
  });

  get(routes.defaultExecutionOptions, async (context) => {
    const threadId = context.req.param("id");
    requirePublicThread(deps.db, threadId);
    return context.json(
      (
        await tryResolveExistingThreadExecutionPlan(deps, {
          executionSource: "client/turn/requested",
          input: {},
          threadId,
        })
      )?.resolvedExecution ?? null,
    );
  });

  get(routes.worktreeFile, async (context) =>
    serveThreadWorktreeRawFile(
      deps,
      context.req.param("id"),
      context.req.param("filePath"),
      {
        ifNoneMatch: context.req.header("if-none-match"),
        ifRange: context.req.header("if-range"),
        range: context.req.header("range"),
      },
    ),
  );

  get(routes.storageFiles, async (context, query) => {
    const target = await requireThreadStorageTarget(deps, {
      threadId: context.req.param("id"),
    });
    const limit = parseFileListLimit(query.limit);

    try {
      const result = await callHostRetryableOnlineRpc(deps, {
        hostId: target.hostId,
        timeoutMs: COMMAND_TIMEOUT_MS,
        command: {
          type: "host.list_files",
          path: target.storagePath,
          ...(query.query ? { query: query.query } : {}),
          limit,
          includeHidden: THREAD_STORAGE_PATH_LIST_INCLUDE_HIDDEN,
          respectGitIgnore: false,
          excludeNames: [
            ...DEFAULT_PATH_LIST_EXCLUDE_NAMES,
            LEGACY_CHAT_FILE_COPIES_FOLDER,
          ],
        },
      });
      return context.json({
        files: result.files,
        truncated: result.truncated,
        storageRootPath: target.storagePath,
      });
    } catch (error) {
      if (error instanceof ApiError && error.body.code === "ENOENT") {
        return context.json({
          files: [],
          truncated: false,
          storageRootPath: target.storagePath,
        });
      }
      throw error;
    }
  });

  get(routes.storageLocation, async (context) => {
    const target = await requireThreadStorageTarget(deps, {
      threadId: context.req.param("id"),
    });
    return context.json({
      hostId: target.hostId,
      storageRootPath: target.storagePath,
    });
  });

  get(routes.storageFile, async (context) =>
    serveThreadStorageRawFile(
      deps,
      context.req.param("id"),
      context.req.param("filePath"),
      {
        ifNoneMatch: context.req.header("if-none-match"),
        ifRange: context.req.header("if-range"),
        range: context.req.header("range"),
      },
    ),
  );

  get(routes.storagePaths, async (context, query) => {
    const target = await requireThreadStorageTarget(deps, {
      threadId: context.req.param("id"),
    });
    const limit = parseFileListLimit(query.limit);
    const inclusion = parsePathKindInclusion({
      includeFiles: query.includeFiles,
      includeDirectories: query.includeDirectories,
    });

    try {
      const result = await callHostRetryableOnlineRpc(deps, {
        hostId: target.hostId,
        timeoutMs: COMMAND_TIMEOUT_MS,
        command: {
          type: "host.list_paths",
          path: target.storagePath,
          ...(query.query ? { query: query.query } : {}),
          limit,
          includeFiles: inclusion.includeFiles,
          includeDirectories: inclusion.includeDirectories,
          includeHidden: THREAD_STORAGE_PATH_LIST_INCLUDE_HIDDEN,
          respectGitIgnore: false,
          excludeNames: [
            ...DEFAULT_PATH_LIST_EXCLUDE_NAMES,
            LEGACY_CHAT_FILE_COPIES_FOLDER,
          ],
        },
      });
      return context.json({
        paths: result.paths,
        truncated: result.truncated,
        storageRootPath: target.storagePath,
      });
    } catch (error) {
      if (error instanceof ApiError && error.body.code === "ENOENT") {
        return context.json({
          paths: [],
          truncated: false,
          storageRootPath: target.storagePath,
        });
      }
      throw error;
    }
  });

  get(routes.storageContent, async (context, query) => {
    validateFilePath(query.path);
    const target = await requireThreadStorageTarget(deps, {
      threadId: context.req.param("id"),
    });

    return serveDaemonFileContent(
      deps,
      {
        hostId: target.hostId,
        ifNoneMatch: context.req.header("if-none-match"),
        path: path.join(target.storagePath, query.path),
        rootPath: target.storagePath,
      },
      (result) =>
        createDaemonFileContentResponse(result, {
          ifNoneMatch: context.req.header("if-none-match"),
        }),
      {
        directLocal: {
          ifRange: context.req.header("if-range"),
          range: context.req.header("range"),
        },
      },
    );
  });

  post(routes.hostFilesExist, async (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (isCloudThread(thread)) {
      return context.json({
        existence: await cloudFilesExist(deps, thread.id, payload.paths),
      });
    }
    if (!thread.environmentId) {
      return context.json({ existence: {} });
    }
    const environment = requireEnvironment(deps.db, thread.environmentId);
    return context.json(
      await callHostRetryableOnlineRpc(deps, {
        hostId: environment.hostId,
        timeoutMs: COMMAND_TIMEOUT_MS,
        command: { type: "host.paths_exist", paths: payload.paths },
      }),
    );
  });

  get(routes.hostFileMetadata, async (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (isCloudThread(thread) || !thread.environmentId) {
      throwThreadEnvironmentUnavailable(
        threadEnvironmentUnavailableDetails("never_attached", null),
      );
    }
    const environment = requireEnvironment(deps.db, thread.environmentId);
    const metadata = await callHostRetryableOnlineRpc(deps, {
      hostId: environment.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
      command: { type: "host.file_metadata", path: query.path },
    }).catch(remapDaemonFileRouteError);
    return context.json(metadata);
  });

  get(routes.hostFileContent, async (context, query) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    if (isCloudThread(thread)) {
      return new Response(
        new Uint8Array(await cloudFile(deps, thread.id, query.path)),
        {
          headers: setUntrustedFileHeaders(
            new Headers({
              "content-type":
                lookupMimeType(query.path) || "application/octet-stream",
            }),
          ),
        },
      );
    }
    if (!thread.environmentId) {
      throwThreadEnvironmentUnavailable(
        threadEnvironmentUnavailableDetails("never_attached", null),
      );
    }
    const environment = requireEnvironment(deps.db, thread.environmentId);
    const serve = (file: { path: string; rootPath?: string }) =>
      serveDaemonFileContent(
        deps,
        {
          hostId: environment.hostId,
          ifNoneMatch: context.req.header("if-none-match"),
          ...file,
        },
        (result) =>
          createDaemonFileContentResponse(result, {
            ifNoneMatch: context.req.header("if-none-match"),
          }),
        {
          directLocal: {
            ifRange: context.req.header("if-range"),
            range: context.req.header("range"),
          },
        },
      );

    try {
      return await serve({ path: query.path });
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
      // The file is gone: show the copy the thread kept when its chat showed it.
      const copies = await listChatFileCopies(deps, {
        hostId: environment.hostId,
        path: query.path,
        thread,
      }).catch(() => []);
      for (const copy of copies) {
        try {
          return await serve(copy);
        } catch (copyError) {
          // Only a missing copy sends us to the next one; anything else would just repeat.
          const missing =
            copyError instanceof ApiError && copyError.status === 404;
          if (!missing) break;
        }
      }
      throw error;
    }
  });
}
