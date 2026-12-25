import {
  parseThreadEventRow,
  validatePluginMetadata,
  type JsonObject,
  type JsonValue,
  type PendingInteraction,
  type PendingInteractionResolution,
  type PromptInput,
  type QueuedMessageWaitHolder,
  type ResolvedThreadExecutionOptions,
  type SystemThreadInterruptedEventData,
  type ThreadEventItemType,
  type ThreadEventRow,
  type ThreadEventType,
  type ThreadQueuedMessage,
  type ThreadStatus,
} from "@cloudroom/domain";
import {
  DEFAULT_TURN_RETRY_REASON,
  sidebarBootstrapResponseSchema,
  threadSectionMutationResponseSchema,
  threadSectionSchema,
  threadTabsResponseSchema,
  type CreateQueuedMessageRequest,
  type CreateThreadRequest,
  type CreateThreadSectionRequest,
  type DeleteThreadRequest,
  type DeleteThreadSectionRequest,
  type EditMessageRequest,
  type EditMessageResponse,
  type ForkThreadRequest,
  type MoveThreadRequest,
  type MoveThreadResponse,
  type MoveThreadToWorktreeRequest,
  type MoveThreadToWorktreeResponse,
  type PinThreadRequest,
  type PinThreadResponse,
  type PromptHistoryQuery,
  type PromptHistoryResponse,
  type QueuedMessageListQuery,
  type ReorderPinnedThreadRequest,
  type ReorderQueuedMessageRequest,
  type ResolveThreadMentionsRequest,
  type ResolveThreadMentionsResponse,
  type RetryTurnRequest,
  type RetryTurnResponse,
  type SendMessageRequest,
  type SendMessageResponse,
  type SendQueuedMessageRequest,
  type SendQueuedMessageResponse,
  type ThreadArchiveAllResponse,
  type ThreadChildSummaryResponse,
  type ThreadContextResponse,
  type ThreadConversationOutlineResponse,
  type ThreadCountGroupBy,
  type ThreadCountQuery,
  type ThreadCountResponse,
  type ThreadEventsQuery,
  type ThreadEventWaitQuery,
  type ThreadGetQuery,
  type ThreadListQuery,
  type ThreadListResponse,
  type ThreadOpenFile,
  type ThreadOpenResponse,
  type ThreadOpenSplit,
  type ThreadPaneAction,
  type ThreadPaneActionResponse,
  type ThreadPendingInteractionsResponse,
  type ThreadPluginMetadataResponse,
  type ThreadQueuedMessageListResponse,
  type ThreadResponse,
  type ThreadRequestLookupQuery,
  type ThreadRequestLookupResponse,
  type ThreadRunningResponse,
  type ThreadSearchQuery,
  type ThreadSearchResponse,
  type ThreadSectionMutationResponse,
  type ThreadSectionResponse,
  type ThreadStorageFileListResponse,
  type ThreadStorageFilesQuery,
  type ThreadStorageLocationResponse,
  type ThreadStoragePathListResponse,
  type ThreadStoragePathsQuery,
  type ThreadTabsResponse,
  type ThreadTimelineQuery,
  type ThreadTimelineResponse,
  type ThreadUnarchiveResponse,
  type ThreadWithIncludesResponse,
  type TimelineTurnSummaryDetailsQuery,
  type TimelineTurnSummaryDetailsResponse,
  type UpdateQueuedMessageRequest,
  type UpdateThreadRequest,
  type UpdateThreadResponse,
  type UpdateThreadSectionRequest,
  type UpdateThreadTabsRequest,
} from "@cloudroom/server-contract";
import { RoomHttpError } from "../http.js";
import { boolStr, withSignal, type CreateSdkAreaArgs } from "./common.js";

// ---------------------------------------------------------------------------
// Thread Sections
// ---------------------------------------------------------------------------

export type ThreadSectionCreateResult = ThreadSectionResponse;
export type ThreadSectionUpdateResult = ThreadSectionMutationResponse;
export type ThreadSectionDeleteResult = ThreadSectionMutationResponse;
export type ThreadSectionListResult = ThreadSectionResponse[];

export interface ThreadSectionListArgs {
  signal?: AbortSignal;
}
export interface ThreadSectionsArea {
  create(args: CreateThreadSectionRequest): Promise<ThreadSectionCreateResult>;
  delete(args: DeleteThreadSectionRequest): Promise<ThreadSectionDeleteResult>;
  list(args?: ThreadSectionListArgs): Promise<ThreadSectionListResult>;
  update(args: UpdateThreadSectionRequest): Promise<ThreadSectionUpdateResult>;
}

export function createThreadSectionsArea({ transport }: CreateSdkAreaArgs): ThreadSectionsArea {
  const sec = () => transport.api.v1["thread-sections"];
  return {
    async create(json) {
      return threadSectionSchema.parse(await transport.readJson(sec().$post({ json })));
    },
    async delete(json) {
      return threadSectionMutationResponseSchema.parse(await transport.readJson(sec().$delete({ json })));
    },
    async list(input) {
      const body = await transport.readJson(transport.api.v1["sidebar-bootstrap"].$get({}, ...withSignal(input?.signal)));
      return sidebarBootstrapResponseSchema.parse(body).sections;
    },
    async update(json) {
      return threadSectionMutationResponseSchema.parse(await transport.readJson(sec().$patch({ json })));
    },
  };
}

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

export const DEFAULT_THREAD_WAIT_TIMEOUT_MS = 20 * 60 * 1_000;
export const DEFAULT_THREAD_WAIT_POLL_INTERVAL_MS = 250;
const QUEUED_IDLE_GRACE_MS = 5_000;
const EVENT_LONG_POLL_MAX_MS = 20_000;
const RESET_MAX_RETRIES = 3;
const RESET_CODES = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]);
/** How long a wait retries a refused connection after the server last answered: a local server restart (#3872). */
export const SERVER_RESTART_GRACE_MS = 2 * 60_000;
const SERVER_RESTART_RETRY_MS = 1_000;

export interface ThreadListArgs {
  archived?: boolean;
  /** With `sort: "id"`: only threads whose ID sorts before this one. */
  beforeId?: string;
  environmentId?: string;
  executionTarget?: ThreadListQuery["executionTarget"];
  sectionId?: string;
  hasParent?: boolean;
  includeHidden?: boolean;
  includeMentionableHidden?: boolean;
  limit?: number;
  offset?: number;
  originKind?: ThreadListQuery["originKind"];
  originPluginId?: string;
  parentThreadId?: string;
  pinned?: boolean;
  projectId?: string;
  providerId?: string;
  signal?: AbortSignal;
  sort?: ThreadListQuery["sort"];
  sourceThreadId?: string;
  status?: ThreadListQuery["status"];
  unsectioned?: boolean;
}
export interface ThreadSearchArgs extends ThreadSearchQuery {
  signal?: AbortSignal;
}
export interface ThreadCountArgs {
  archivedOnly?: boolean;
  groupBy?: ThreadCountGroupBy;
  hostId?: string;
  includeMentionableHidden?: boolean;
  parentThreadId?: string;
  projectId?: string;
  providerId?: string;
  signal?: AbortSignal;
  status?: ThreadStatus;
}
export interface ThreadResolveMentionsArgs extends ResolveThreadMentionsRequest {
  signal?: AbortSignal;
}
export interface ThreadGetArgs {
  include?: ThreadGetQuery["include"];
  signal?: AbortSignal;
  threadId: string;
}

export type ThreadGetResult = ThreadResponse | ThreadWithIncludesResponse;
export type ThreadCountResult = ThreadCountResponse;
export type ThreadRunningResult = ThreadRunningResponse;
export interface ThreadRequestLookupArgs extends ThreadRequestLookupQuery {
  signal?: AbortSignal;
}
export type ThreadListResult = ThreadListResponse;
export type ThreadSearchResult = ThreadSearchResponse;
export type ThreadResolveMentionsResult = ResolveThreadMentionsResponse;
export interface ThreadOutputResponse {
  output: string | null;
  /** The thread is busy (not idle or error), so `output` may be progress, not a final answer (#3025). */
  outputInProgress?: true;
  /** A newer reply an active thread is still writing, not yet in `output` (#2451). */
  partialOutput?: string;
  error?: string | null;
  /** The recorded stop, when the last turn was interrupted (#1159). */
  interruption?: SystemThreadInterruptedEventData | null;
}
export type ThreadMutationResult = ThreadResponse;
export type ThreadPluginMetadataResult = ThreadPluginMetadataResponse;
export interface PluginThreadMetadataListResult {
  threads: { threadId: string; metadata: ThreadPluginMetadataResponse }[];
}
export type ThreadSpawnResult = ThreadResponse;
export type ThreadForkResult = ThreadResponse;
export type ThreadInteractionGetResult = PendingInteraction;
export type ThreadInteractionListResult = ThreadPendingInteractionsResponse;
export type ThreadInteractionResolveResult = PendingInteraction;
export type ThreadInteractionRespondResult = PendingInteraction;
export type ThreadInteractionCancelResult = PendingInteraction;
export type ThreadEventsListResult = ThreadEventRow[];
export type ThreadEventWaitResult = ThreadEventRow | null;
export type ThreadContextResult = ThreadContextResponse;
export type ThreadTimelineResult = ThreadTimelineResponse;
export type ThreadArchiveResult = ThreadArchiveAllResponse;
export type ThreadOpenResult = ThreadOpenResponse;
export type ThreadPaneActionResult = ThreadPaneActionResponse;
export type ThreadDeleteResult = { ok: true };
export type ThreadSendResult = SendMessageResponse;
export type ThreadRetryResult = RetryTurnResponse;
export type ThreadEditMessageResult = EditMessageResponse;
export type ThreadStopResult = { ok: true; cancelledRetries: number };
export type ThreadCompactResult = { ok: true };
export type ThreadBannerActionResult = { ok: true };
export type ThreadUnarchiveResult = ThreadUnarchiveResponse;
export type ThreadArchiveAllResult = ThreadArchiveAllResponse;
export type ThreadReadStateResult = ThreadResponse;
export type ThreadPinOrderResult = ThreadListResponse;
export type ThreadPromptHistoryResult = PromptHistoryResponse;
export type ThreadQueuedMessagesResult = ThreadQueuedMessageListResponse;
export type ThreadQueuedMessageCreateResult = ThreadQueuedMessage;
export type ThreadQueuedMessageUpdateResult = ThreadQueuedMessage;
export type ThreadQueuedMessageDeleteResult = { ok: true };
export type ThreadQueuedMessageReorderResult = ThreadQueuedMessageListResponse;
export type ThreadQueuedMessageSendResult = SendQueuedMessageResponse;
export type ThreadQueueListResult = ThreadQueuedMessageListResponse;
export type ThreadTabsResult = ThreadTabsResponse;
export type ThreadTabsUpdateResult = ThreadTabsResponse;
export type ThreadStorageFilesResult = ThreadStorageFileListResponse;
export type ThreadStorageLocationResult = ThreadStorageLocationResponse;
export type ThreadStoragePathsResult = ThreadStoragePathListResponse;
export type ThreadChildSummaryResult = ThreadChildSummaryResponse;
export type ThreadDefaultExecutionOptionsResult = ResolvedThreadExecutionOptions | null;
export type ThreadConversationOutlineResult = ThreadConversationOutlineResponse;
export type ThreadTimelineTurnSummaryDetailsResult = TimelineTurnSummaryDetailsResponse;

export interface ThreadSpawnBaseArgs
  extends Omit<CreateThreadRequest, "input" | "origin" | "originKind" | "startedOnBehalfOf"> {
  origin?: CreateThreadRequest["origin"];
  originKind?: CreateThreadRequest["originKind"];
  startedOnBehalfOf?: CreateThreadRequest["startedOnBehalfOf"];
}
export type ThreadSpawnArgs = ThreadSpawnBaseArgs &
  ({ input: CreateThreadRequest["input"]; prompt?: never } | { input?: never; prompt: string });

export interface ThreadForkArgs extends Omit<ForkThreadRequest, "origin" | "visibility"> {
  origin?: ForkThreadRequest["origin"];
  visibility?: ForkThreadRequest["visibility"];
}
export interface ThreadUpdateArgs extends UpdateThreadRequest {
  threadId: string;
}
export interface PluginThreadMetadataListArgs {
  pluginId: string;
  threadIds: readonly string[];
  signal?: AbortSignal;
}
export interface ThreadPluginMetadataArgs {
  pluginId: string;
  signal?: AbortSignal;
  threadId: string;
}
export interface ThreadPluginMetadataUpdateArgs {
  threadId: string;
  pluginId: string;
  set?: JsonObject;
  remove?: string[];
  signal?: AbortSignal;
}
export interface ThreadDeleteArgs extends DeleteThreadRequest {
  threadId: string;
}
export interface ThreadSendArgs extends SendMessageRequest {
  threadId: string;
}
export interface ThreadEditMessageArgs extends EditMessageRequest {
  threadId: string;
}
export interface ThreadRetryArgs {
  threadId: string;
  turnRequestId?: string;
  sendAt?: number;
  reason?: string;
  accountSwitch?: RetryTurnRequest["accountSwitch"];
  confirmedModel?: string;
  freshSession?: true;
}
export interface ThreadActionArgs {
  signal?: AbortSignal;
  threadId: string;
}
export interface ThreadStopArgs extends ThreadActionArgs {
  endProcesses?: boolean;
}
export interface ThreadCompactArgs extends ThreadActionArgs {
  then?: string;
}
export interface ThreadArchiveAllArgs extends ThreadActionArgs {
  includeLive?: boolean;
}
export interface ThreadUnarchiveArgs extends ThreadActionArgs {
  keepParent?: boolean;
  withChildren?: boolean;
}
export interface ThreadGoalSetArgs extends ThreadActionArgs {
  status?: "active" | "paused";
  objective?: string;
}
export interface ThreadStatusArgs extends ThreadActionArgs {
  signal?: AbortSignal;
}
export interface ThreadPromptHistoryArgs extends PromptHistoryQuery {
  signal?: AbortSignal;
  threadId: string;
}
export interface ThreadPinOrderArgs extends ReorderPinnedThreadRequest {
  threadId: string;
}
export interface ThreadMoveArgs extends MoveThreadRequest {
  threadId: string;
}
export interface ThreadWorktreeArgs extends MoveThreadToWorktreeRequest {
  threadId: string;
}
export interface ThreadQueuedMessageArgs {
  signal?: AbortSignal;
  threadId: string;
}
export interface ThreadQueuedMessageCreateArgs extends CreateQueuedMessageRequest {
  threadId: string;
}
export interface ThreadQueuedMessageTargetArgs {
  queuedMessageId: string;
  threadId: string;
}
export interface ThreadQueuedMessageUpdateArgs extends ThreadQueuedMessageTargetArgs, UpdateQueuedMessageRequest {}
export interface ThreadQueuedMessageSendArgs extends ThreadQueuedMessageTargetArgs, SendQueuedMessageRequest {}
export interface ThreadQueuedMessageReorderArgs extends ThreadQueuedMessageTargetArgs, ReorderQueuedMessageRequest {}
export interface ThreadQueueListArgs {
  waitHolder?: QueuedMessageWaitHolder;
  signal?: AbortSignal;
  threadId?: string;
}
export interface ThreadStorageFilesArgs extends ThreadStorageFilesQuery {
  signal?: AbortSignal;
  threadId: string;
}
export interface ThreadStoragePathsArgs extends ThreadStoragePathsQuery {
  signal?: AbortSignal;
  threadId: string;
}
export interface ThreadTimelineTurnSummaryDetailsArgs extends TimelineTurnSummaryDetailsQuery {
  signal?: AbortSignal;
  threadId: string;
}
export interface ThreadTabsUpdateArgs extends UpdateThreadTabsRequest {
  threadId: string;
}
export interface ThreadOpenArgs {
  threadId: string;
  split?: ThreadOpenSplit;
  file: ThreadOpenFile | null;
}
export interface ThreadPaneActionArgs {
  action: ThreadPaneAction;
  threadId: string;
}
export interface ThreadEventsListArgs {
  afterSeq?: string;
  beforeSeq?: string;
  limit?: string;
  order?: "asc" | "desc";
  signal?: AbortSignal;
  threadId: string;
  types?: readonly [ThreadEventType, ...ThreadEventType[]];
  /** Only item events of these kinds, e.g. commands and file changes. */
  experimental_itemKinds?: readonly [
    ThreadEventItemType,
    ...ThreadEventItemType[],
  ];
  /** Drop output, diff and reasoning bodies; file changes get `diffStats`. */
  experimental_compact?: boolean;
}
export interface ThreadEventWaitArgs {
  afterSeq?: string;
  signal?: AbortSignal;
  threadId: string;
  type: string;
  waitMs: string;
}
export interface ThreadTimelineArgs extends ThreadTimelineQuery {
  signal?: AbortSignal;
  threadId: string;
}
export interface ThreadOutputArgs {
  signal?: AbortSignal;
  threadId: string;
}
export interface ThreadInteractionListArgs {
  signal?: AbortSignal;
  threadId: string;
}
export interface ThreadInteractionTargetArgs {
  interactionId: string;
  threadId: string;
}
export interface ThreadInteractionGetArgs extends ThreadInteractionTargetArgs {
  signal?: AbortSignal;
}
export interface ThreadInteractionResolveArgs extends ThreadInteractionTargetArgs {
  resolution: PendingInteractionResolution;
}
export interface ThreadInteractionRespondArgs extends ThreadInteractionTargetArgs {
  value: JsonValue;
}

export type ThreadWaitTarget =
  | { kind: "status"; status: ThreadStatus }
  | { kind: "event"; eventType: string };

export interface ThreadWaitArgs {
  event?: string;
  pollIntervalMs?: number;
  signal?: AbortSignal;
  status?: ThreadStatus;
  threadId: string;
  timeoutMs?: number;
}

export type ThreadWaitResult =
  | { event: NonNullable<ThreadEventWaitResult>; matched: true; target: Extract<ThreadWaitTarget, { kind: "event" }>; threadId: string }
  | { matched: true; target: Extract<ThreadWaitTarget, { kind: "status" }>; thread: ThreadGetResult; threadId: string };

export class ThreadWaitTimeoutError extends Error {
  readonly target: ThreadWaitTarget;
  readonly threadId: string;

  constructor(args: { target: ThreadWaitTarget; threadId: string }) {
    super(
      args.target.kind === "status"
        ? `Timed out waiting for thread ${args.threadId} to reach status ${args.target.status}.`
        : `Timed out waiting for thread ${args.threadId} event ${args.target.eventType}.`,
    );
    this.name = "ThreadWaitTimeoutError";
    this.target = args.target;
    this.threadId = args.threadId;
  }
}

export class ThreadWaitUnreachableError extends Error {
  readonly currentStatus: ThreadStatus;
  readonly target: Extract<ThreadWaitTarget, { kind: "status" }>;
  readonly threadId: string;

  constructor(args: { currentStatus: ThreadStatus; target: Extract<ThreadWaitTarget, { kind: "status" }>; threadId: string }) {
    super(
      `Thread ${args.threadId} is in status ${args.currentStatus} and will not reach idle by waiting alone. Inspect it with 'room-cli thread show ${args.threadId}' and recover by sending a follow-up.`,
    );
    this.name = "ThreadWaitUnreachableError";
    this.currentStatus = args.currentStatus;
    this.target = args.target;
    this.threadId = args.threadId;
  }
}

export interface ThreadInteractionsArea {
  cancel(args: ThreadInteractionTargetArgs): Promise<ThreadInteractionCancelResult>;
  get(args: ThreadInteractionGetArgs): Promise<ThreadInteractionGetResult>;
  list(args: ThreadInteractionListArgs): Promise<ThreadInteractionListResult>;
  resolve(args: ThreadInteractionResolveArgs): Promise<ThreadInteractionResolveResult>;
  respond(args: ThreadInteractionRespondArgs): Promise<ThreadInteractionRespondResult>;
}
export interface ThreadEventsArea {
  list(args: ThreadEventsListArgs): Promise<ThreadEventsListResult>;
  wait(args: ThreadEventWaitArgs): Promise<ThreadEventWaitResult>;
}
export interface ThreadQueuedMessagesArea {
  create(args: ThreadQueuedMessageCreateArgs): Promise<ThreadQueuedMessageCreateResult>;
  delete(args: ThreadQueuedMessageTargetArgs): Promise<ThreadQueuedMessageDeleteResult>;
  list(args: ThreadQueuedMessageArgs): Promise<ThreadQueuedMessagesResult>;
  reorder(args: ThreadQueuedMessageReorderArgs): Promise<ThreadQueuedMessageReorderResult>;
  send(args: ThreadQueuedMessageSendArgs): Promise<ThreadQueuedMessageSendResult>;
  update(args: ThreadQueuedMessageUpdateArgs): Promise<ThreadQueuedMessageUpdateResult>;
}
export interface ThreadTabsArea {
  get(args: ThreadStatusArgs): Promise<ThreadTabsResult>;
  update(args: ThreadTabsUpdateArgs): Promise<ThreadTabsUpdateResult>;
}
export interface ThreadQueueArea {
  list(args?: ThreadQueueListArgs): Promise<ThreadQueueListResult>;
}

export interface ThreadsArea {
  archive(args: ThreadActionArgs): Promise<ThreadArchiveResult>;
  archiveAll(args: ThreadArchiveAllArgs): Promise<ThreadArchiveAllResult>;
  childSummary(args: ThreadStatusArgs): Promise<ThreadChildSummaryResult>;
  compact(args: ThreadCompactArgs): Promise<ThreadCompactResult>;
  cancelPlan(args: ThreadActionArgs): Promise<ThreadBannerActionResult>;
  clearContext(args: ThreadActionArgs): Promise<ThreadBannerActionResult>;
  clearGoal(args: ThreadActionArgs): Promise<ThreadBannerActionResult>;
  setGoal(args: ThreadGoalSetArgs): Promise<ThreadBannerActionResult>;
  conversationOutline(args: ThreadStatusArgs): Promise<ThreadConversationOutlineResult>;
  count(args?: ThreadCountArgs): Promise<ThreadCountResult>;
  messageForkPoint(args: ThreadStatusArgs & { sequence: number }): Promise<{ exact: boolean; sequence: number | null }>;
  defaultExecutionOptions(args: ThreadStatusArgs): Promise<ThreadDefaultExecutionOptionsResult>;
  delete(args: ThreadDeleteArgs): Promise<ThreadDeleteResult>;
  /** What a spawn's request ID made in a project, without spawning (#3556). */
  experimental_findByRequestId(
    args: ThreadRequestLookupArgs,
  ): Promise<ThreadRequestLookupResponse>;
  editMessage(args: ThreadEditMessageArgs): Promise<ThreadEditMessageResult>;
  events: ThreadEventsArea;
  fork(args: ThreadForkArgs): Promise<ThreadForkResult>;
  get(args: ThreadGetArgs): Promise<ThreadGetResult>;
  getPluginMetadata(args: ThreadPluginMetadataArgs): Promise<ThreadPluginMetadataResult>;
  updatePluginMetadata(args: ThreadPluginMetadataUpdateArgs): Promise<ThreadPluginMetadataResult>;
  queue: ThreadQueueArea;
  interactions: ThreadInteractionsArea;
  list(args?: ThreadListArgs): Promise<ThreadListResult>;
  listRunning(args?: { signal?: AbortSignal }): Promise<ThreadRunningResult>;
  markRead(args: ThreadActionArgs): Promise<ThreadReadStateResult>;
  markUnread(args: ThreadActionArgs): Promise<ThreadReadStateResult>;
  open(args: ThreadOpenArgs): Promise<ThreadOpenResult>;
  paneAction(args: ThreadPaneActionArgs): Promise<ThreadPaneActionResult>;
  output(args: ThreadOutputArgs): Promise<ThreadOutputResponse>;
  move(args: ThreadMoveArgs): Promise<MoveThreadResponse>;
  worktree(args: ThreadWorktreeArgs): Promise<MoveThreadToWorktreeResponse>;
  pin(args: ThreadActionArgs & PinThreadRequest): Promise<PinThreadResponse>;
  promptHistory(args: ThreadPromptHistoryArgs): Promise<ThreadPromptHistoryResult>;
  queuedMessages: ThreadQueuedMessagesArea;
  reorderPinned(args: ThreadPinOrderArgs): Promise<ThreadPinOrderResult>;
  resolveMentions(args: ThreadResolveMentionsArgs): Promise<ThreadResolveMentionsResult>;
  retry(args: ThreadRetryArgs): Promise<ThreadRetryResult>;
  search(args: ThreadSearchArgs): Promise<ThreadSearchResult>;
  send(args: ThreadSendArgs): Promise<ThreadSendResult>;
  spawn(args: ThreadSpawnArgs): Promise<ThreadSpawnResult>;
  stop(args: ThreadStopArgs): Promise<ThreadStopResult>;
  tabs: ThreadTabsArea;
  context(args: ThreadStatusArgs): Promise<ThreadContextResult>;
  timeline(args: ThreadTimelineArgs): Promise<ThreadTimelineResult>;
  timelineTurnSummaryDetails(args: ThreadTimelineTurnSummaryDetailsArgs): Promise<ThreadTimelineTurnSummaryDetailsResult>;
  storageFiles(args: ThreadStorageFilesArgs): Promise<ThreadStorageFilesResult>;
  storageLocation(args: ThreadStatusArgs): Promise<ThreadStorageLocationResult>;
  storagePaths(args: ThreadStoragePathsArgs): Promise<ThreadStoragePathsResult>;
  unarchive(args: ThreadUnarchiveArgs): Promise<ThreadUnarchiveResult>;
  unpin(args: ThreadActionArgs): Promise<ThreadMutationResult>;
  update(args: ThreadUpdateArgs): Promise<UpdateThreadResponse>;
  wait(args: ThreadWaitArgs): Promise<ThreadWaitResult>;
}

// Retry transient socket resets and relay 502/504s on idempotent wait reads before deadline (#1046, #2446, #3401).
// `thread wait --children` reuses this for its list reads (#2283). A refused connection is retried every second until
// `refusedUntil`, which a wait sets once the server has answered, so a local server restart doesn't end it (#3872).
export async function retryConnectionReset<T>(
  deadline: number,
  fn: () => Promise<T>,
  refusedUntil = 0,
): Promise<T> {
  for (let resets = 0; ;) {
    try {
      return await fn();
    } catch (err) {
      const code = err instanceof TypeError ? (err.cause as { code?: unknown } | null | undefined)?.code : undefined;
      // The SDK wraps a refused fetch in "Cannot connect to Cloudroom server" (http.ts).
      const refused =
        err instanceof Error &&
        err.cause instanceof TypeError &&
        (err.cause.cause as { code?: unknown } | null | undefined)?.code ===
          "ECONNREFUSED";
      if (refused && Date.now() < Math.min(refusedUntil, deadline)) {
        await pause(SERVER_RESTART_RETRY_MS);
        continue;
      }
      const transient =
        (err instanceof RoomHttpError && (err.status === 502 || err.status === 504)) ||
        (typeof code === "string" && RESET_CODES.has(code));
      if (!transient || resets >= RESET_MAX_RETRIES || Date.now() >= deadline)
        throw err;
      resets += 1;
    }
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function resolvePromptInput(args: ThreadSpawnArgs): PromptInput[] {
  if (args.input !== undefined && args.prompt !== undefined) {
    throw new Error("Provide only one of input or prompt.");
  }
  return args.input !== undefined ? args.input : [{ type: "text", text: args.prompt, mentions: [] }];
}

function parseWaitOptions(args: ThreadWaitArgs): { pollIntervalMs: number; target: ThreadWaitTarget; timeoutMs: number } {
  const timeoutMs = args.timeoutMs ?? DEFAULT_THREAD_WAIT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError("Timeout must be a non-negative number of milliseconds.");
  }
  const pollIntervalMs = args.pollIntervalMs ?? DEFAULT_THREAD_WAIT_POLL_INTERVAL_MS;
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1) {
    throw new RangeError("Poll interval must be a positive integer number of milliseconds.");
  }
  if (args.status !== undefined && args.event !== undefined) {
    throw new Error("Provide only one of status or event.");
  }
  const target: ThreadWaitTarget =
    args.event !== undefined ? { kind: "event", eventType: args.event } : { kind: "status", status: args.status ?? "idle" };
  return { pollIntervalMs, target, timeoutMs };
}

export function createThreadsArea({ transport }: CreateSdkAreaArgs): ThreadsArea {
  const th = () => transport.api.v1.threads;

  const get = async ({ threadId, include, signal }: ThreadGetArgs) =>
    transport.readJson(
      th()[":id"].$get({ param: { id: threadId }, ...(include === undefined ? {} : { query: { include } }) }, ...withSignal(signal)),
    );

  const archiveAll = async ({ threadId, includeLive }: ThreadArchiveAllArgs): Promise<ThreadArchiveAllResult> =>
    transport.readJson(
      th()[":id"]["archive-all"].$post({
        param: { id: threadId },
        ...(includeLive ? { query: { includeLive: "true" } } : {}),
      }),
    );

  const events: ThreadEventsArea = {
    list: async ({
      threadId,
      afterSeq,
      beforeSeq,
      limit,
      order,
      types,
      experimental_itemKinds,
      experimental_compact,
      signal,
    }) => {
      const query: ThreadEventsQuery = {
        ...(afterSeq !== undefined ? { afterSeq } : {}),
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(order !== undefined ? { order } : {}),
        ...(types !== undefined ? { types: types.join(",") } : {}),
        ...(experimental_itemKinds !== undefined
          ? { itemKinds: experimental_itemKinds.join(",") }
          : {}),
        ...(experimental_compact ? { compact: "true" as const } : {}),
      };
      return transport.readJson(th()[":id"].events.$get({ param: { id: threadId }, query }, ...withSignal(signal)));
    },
    async wait({ threadId, afterSeq, type, waitMs, signal }) {
      const query: ThreadEventWaitQuery = {
        ...(afterSeq !== undefined ? { afterSeq } : {}),
        type,
        ...(waitMs !== undefined ? { waitMs } : {}),
      };
      const res = await transport.resolve(
        th()[":id"].events.wait.$get({ param: { id: threadId }, query }, ...withSignal(signal)),
      );
      const status: number = res.status;
      if (status === 204) return null;
      return parseThreadEventRow(await res.json());
    },
  };

  const interactions: ThreadInteractionsArea = {
    cancel: async ({ threadId, interactionId }) =>
      transport.readJson(th()[":id"].interactions[":interactionId"].cancel.$post({ param: { id: threadId, interactionId } })),
    get: async ({ threadId, interactionId, signal }) =>
      transport.readJson(
        th()[":id"].interactions[":interactionId"].$get({ param: { id: threadId, interactionId } }, ...withSignal(signal)),
      ),
    list: async ({ threadId, signal }) =>
      transport.readJson(th()[":id"].interactions.$get({ param: { id: threadId } }, ...withSignal(signal))),
    resolve: async ({ threadId, interactionId, resolution }) =>
      transport.readJson(
        th()[":id"].interactions[":interactionId"].resolve.$post({
          param: { id: threadId, interactionId },
          json: resolution,
        }),
      ),
    respond: async ({ threadId, interactionId, value }) =>
      transport.readJson(
        th()[":id"].interactions[":interactionId"].respond.$post({
          param: { id: threadId, interactionId },
          json: { value },
        }),
      ),
  };

  const queuedMessages: ThreadQueuedMessagesArea = {
    create: async ({ threadId, ...json }) =>
      transport.readJson(th()[":id"]["queued-messages"].$post({ param: { id: threadId }, json })),
    async delete({ threadId, queuedMessageId }) {
      await transport.readVoid(
        th()[":id"]["queued-messages"][":queuedMessageId"].$delete({ param: { id: threadId, queuedMessageId } }),
      );
      return { ok: true };
    },
    list: async ({ threadId, signal }) =>
      transport.readJson(th()[":id"]["queued-messages"].$get({ param: { id: threadId } }, ...withSignal(signal))),
    reorder: async ({ threadId, queuedMessageId, previousQueuedMessageId, nextQueuedMessageId }) =>
      transport.readJson(
        th()[":id"]["queued-messages"][":queuedMessageId"].order.$patch({
          param: { id: threadId, queuedMessageId },
          json: { previousQueuedMessageId, nextQueuedMessageId },
        }),
      ),
    send: async ({ threadId, queuedMessageId, mode }) =>
      transport.readJson(
        th()[":id"]["queued-messages"][":queuedMessageId"].send.$post({
          param: { id: threadId, queuedMessageId },
          json: { mode },
        }),
      ),
    update: async ({ threadId, queuedMessageId, ...json }) =>
      transport.readJson(
        th()[":id"]["queued-messages"][":queuedMessageId"].$patch({ param: { id: threadId, queuedMessageId }, json }),
      ),
  };

  const queue: ThreadQueueArea = {
    list: async (input) => {
      const query: QueuedMessageListQuery = {
        ...(input?.threadId !== undefined ? { threadId: input.threadId } : {}),
        ...(input?.waitHolder !== undefined ? { waitHolder: input.waitHolder } : {}),
      };
      return transport.readJson(
        transport.api.v1["queued-messages"].$get({ query }, ...withSignal(input?.signal)),
      );
    },
  };

  const tabs: ThreadTabsArea = {
    async get({ threadId, signal }) {
      return threadTabsResponseSchema.parse(
        await transport.readJson(th()[":id"].tabs.$get({ param: { id: threadId } }, ...withSignal(signal))),
      );
    },
    async update({ threadId, expectedRevision, tabs: nextTabs }) {
      return threadTabsResponseSchema.parse(
        await transport.readJson(
          th()[":id"].tabs.$put({ param: { id: threadId }, json: { expectedRevision, tabs: nextTabs } }),
        ),
      );
    },
  };

  return {
    archive: archiveAll,
    archiveAll,
    events,
    interactions,
    queuedMessages,
    queue,
    tabs,
    get,
    childSummary: async ({ threadId, signal }) =>
      transport.readJson(th()[":id"]["child-summary"].$get({ param: { id: threadId } }, ...withSignal(signal))),
    conversationOutline: async ({ threadId, signal }) =>
      transport.readJson(th()[":id"]["conversation-outline"].$get({ param: { id: threadId } }, ...withSignal(signal))),
    count: async (input) => {
      const query: ThreadCountQuery = {
        ...(input?.status !== undefined ? { status: input.status } : {}),
        ...(input?.hostId !== undefined ? { hostId: input.hostId } : {}),
        ...(input?.providerId !== undefined ? { providerId: input.providerId } : {}),
        ...(input?.projectId !== undefined ? { projectId: input.projectId } : {}),
        ...(input?.parentThreadId !== undefined ? { parentThreadId: input.parentThreadId } : {}),
        ...(input?.groupBy !== undefined ? { groupBy: input.groupBy } : {}),
        ...(input?.archivedOnly ? { archivedOnly: "true" } : {}),
        ...(input?.includeMentionableHidden ? { includeMentionableHidden: "true" } : {}),
      };
      return transport.readJson(th().count.$get({ query }, ...withSignal(input?.signal)));
    },
    listRunning: async (input) => transport.readJson(th().running.$get({}, ...withSignal(input?.signal))),
    experimental_findByRequestId: async ({ projectId, requestId, signal }) =>
      transport.readJson(
        th()["by-request-id"].$get(
          { query: { projectId, requestId } },
          ...withSignal(signal),
        ),
      ),
    messageForkPoint: async ({ threadId, sequence, signal }) =>
      transport.readJson(
        th()[":id"]["fork-point"][":sequence"].$get({ param: { id: threadId, sequence: String(sequence) } }, ...withSignal(signal)),
      ),
    defaultExecutionOptions: async ({ threadId, signal }) =>
      transport.readJson(th()[":id"]["default-execution-options"].$get({ param: { id: threadId } }, ...withSignal(signal))),
    async delete({ threadId, childThreadsConfirmed }) {
      await transport.readVoid(th()[":id"].$delete({ param: { id: threadId }, json: { childThreadsConfirmed } }));
      return { ok: true };
    },
    editMessage: async ({ threadId, ...json }) =>
      transport.readJson(th()[":id"]["edit-message"].$post({ param: { id: threadId }, json })),
    fork: async (input) =>
      transport.readJson(
        th().fork.$post({
          json: {
            ...input,
            ...(input.pluginMetadata === undefined ? {} : { pluginMetadata: validatePluginMetadata(input.pluginMetadata) }),
            origin: input.origin ?? "sdk",
            visibility: input.visibility ?? "visible",
          },
        }),
      ),
    getPluginMetadata: async ({ threadId, pluginId, signal }) =>
      transport.readJson(
        th()[":id"]["plugin-metadata"].$get({ param: { id: threadId }, query: { pluginId } }, ...withSignal(signal)),
      ),
    updatePluginMetadata: async ({ threadId, pluginId, set, remove, signal }) =>
      transport.readJson(
        th()[":id"]["plugin-metadata"].$patch(
          {
            param: { id: threadId },
            json: {
              pluginId,
              ...(set === undefined ? {} : { set: validatePluginMetadata(set) }),
              ...(remove === undefined ? {} : { remove }),
            },
          },
          ...withSignal(signal),
        ),
      ),
    list: async (input) => {
      const pinned = boolStr(input?.pinned);
      const archived = boolStr(input?.archived);
      const unsectioned = boolStr(input?.unsectioned);
      const includeHidden = boolStr(input?.includeHidden);
      const includeMentionableHidden = boolStr(input?.includeMentionableHidden);
      const hasParent = boolStr(input?.hasParent);
      const query: ThreadListQuery = {
        ...(input?.status ? { status: input.status } : {}),
        ...(input?.providerId ? { providerId: input.providerId } : {}),
        ...(input?.executionTarget ? { executionTarget: input.executionTarget } : {}),
        ...(pinned !== undefined ? { pinned } : {}),
        ...(input?.sort ? { sort: input.sort } : {}),
        ...(input?.projectId ? { projectId: input.projectId } : {}),
        ...(input?.environmentId ? { environmentId: input.environmentId } : {}),
        ...(input?.parentThreadId ? { parentThreadId: input.parentThreadId } : {}),
        ...(input?.sourceThreadId ? { sourceThreadId: input.sourceThreadId } : {}),
        ...(input?.sectionId ? { sectionId: input.sectionId } : {}),
        ...(input?.originKind ? { originKind: input.originKind } : {}),
        ...(input?.originPluginId ? { originPluginId: input.originPluginId } : {}),
        ...(archived !== undefined ? { archived } : {}),
        ...(unsectioned !== undefined ? { unsectioned } : {}),
        ...(includeHidden !== undefined ? { includeHidden } : {}),
        ...(includeMentionableHidden !== undefined ? { includeMentionableHidden } : {}),
        ...(input?.limit !== undefined ? { limit: String(input.limit) } : {}),
        ...(input?.offset !== undefined ? { offset: String(input.offset) } : {}),
        ...(input?.beforeId ? { beforeId: input.beforeId } : {}),
        ...(hasParent !== undefined ? { hasParent } : {}),
      };
      return transport.readJson(th().$get({ query }, ...withSignal(input?.signal)));
    },
    markRead: async ({ threadId, signal }) =>
      transport.readJson(th()[":id"].read.$post({ param: { id: threadId } }, ...withSignal(signal))),
    markUnread: async ({ threadId, signal }) =>
      transport.readJson(th()[":id"].unread.$post({ param: { id: threadId } }, ...withSignal(signal))),
    output: async ({ threadId, signal }) =>
      transport.readJson(th()[":id"].output.$get({ param: { id: threadId } }, ...withSignal(signal))),
    open: async ({ threadId, split, file }) =>
      transport.readJson(
        th()[":id"].open.$post({ param: { id: threadId }, json: { ...(split === undefined ? {} : { split }), file } }),
      ),
    paneAction: async ({ threadId, action }) =>
      transport.readJson(th()[":id"]["pane-action"].$post({ param: { id: threadId }, json: { action } })),
    move: async ({ threadId, projectId }) =>
      transport.readJson(th()[":id"].move.$post({ param: { id: threadId }, json: { projectId } })),
    worktree: async ({ threadId, carry, self }) =>
      transport.readJson(
        th()[":id"].worktree.$post({
          param: { id: threadId },
          json: { carry: carry ?? [], ...(self === undefined ? {} : { self }) },
        }),
      ),
    pin: async ({ threadId, signal, ...json }) =>
      transport.readJson(th()[":id"].pin.$post({ param: { id: threadId }, json }, ...withSignal(signal))),
    promptHistory: async ({ threadId, limit, signal }) =>
      transport.readJson(th()[":id"]["prompt-history"].$get({ param: { id: threadId }, query: { limit } }, ...withSignal(signal))),
    reorderPinned: async ({ threadId, previousThreadId, nextThreadId }) =>
      transport.readJson(
        th()[":id"]["pin-order"].$patch({ param: { id: threadId }, json: { previousThreadId, nextThreadId } }),
      ),
    resolveMentions: async ({ threadIds, signal }) =>
      transport.readJson(th()["resolve-mentions"].$post({ json: { threadIds } }, ...withSignal(signal))),
    search: async ({ limitPerGroup, query: searchQuery, projectId, hasParent, signal }) => {
      const query: ThreadSearchQuery = {
        query: searchQuery,
        ...(limitPerGroup !== undefined ? { limitPerGroup } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
        ...(hasParent !== undefined ? { hasParent } : {}),
      };
      return transport.readJson(th().search.$get({ query }, ...withSignal(signal)));
    },
    send: async ({ threadId, requestId, input, mode, model, permissionMode, reasoningLevel, senderThreadId, fromComposer, serviceTier, pluginSubmission, executionInputSources, sendAt }) =>
      transport.readJson(
        th()[":id"].send.$post({
          param: { id: threadId },
          json: {
            ...(requestId === undefined ? {} : { requestId }),
            input,
            mode,
            model,
            permissionMode,
            reasoningLevel,
            senderThreadId,
            fromComposer,
            serviceTier,
            pluginSubmission,
            executionInputSources,
            sendAt,
          },
        }),
      ),
    retry: async ({ threadId, turnRequestId, sendAt, reason, accountSwitch, confirmedModel, freshSession }) =>
      transport.readJson(
        th()[":id"].retry.$post({
          param: { id: threadId },
          json: {
            turnRequestId: turnRequestId ?? null,
            sendAt: sendAt ?? null,
            reason: reason ?? DEFAULT_TURN_RETRY_REASON,
            ...(accountSwitch ? { accountSwitch } : {}),
            ...(confirmedModel ? { confirmedModel } : {}),
            ...(freshSession ? { freshSession: true } : {}),
          },
        }),
      ),
    spawn: async (args) => {
      const { input: _in, prompt: _p, origin, originKind, startedOnBehalfOf, ...rest } = args;
      return transport.readJson(
        th().$post({
          json: {
            ...rest,
            ...(args.pluginMetadata === undefined ? {} : { pluginMetadata: validatePluginMetadata(args.pluginMetadata) }),
            input: resolvePromptInput(args),
            origin: origin ?? "sdk",
            startedOnBehalfOf: startedOnBehalfOf ?? null,
            originKind: originKind ?? null,
          },
        }),
      );
    },
    async stop({ threadId, endProcesses }) {
      const res: { cancelledRetries?: number } = await transport.readJson(
        th()[":id"].stop.$post({
          param: { id: threadId },
          ...(endProcesses ? { query: { endProcesses: "true" } } : {}),
        }),
      );
      return { ok: true, cancelledRetries: res.cancelledRetries ?? 0 };
    },
    async compact({ threadId, then }) {
      await transport.readVoid(
        th()[":id"].compact.$post({ param: { id: threadId }, json: then === undefined ? {} : { then } }),
      );
      return { ok: true };
    },
    async clearContext({ threadId }) {
      await transport.readVoid(th()[":id"].context.clear.$post({ param: { id: threadId } }));
      return { ok: true };
    },
    async cancelPlan({ threadId }) {
      await transport.readVoid(th()[":id"].plan.cancel.$post({ param: { id: threadId } }));
      return { ok: true };
    },
    async clearGoal({ threadId }) {
      await transport.readVoid(th()[":id"].goal.clear.$post({ param: { id: threadId } }));
      return { ok: true };
    },
    async setGoal({ threadId, status, objective }) {
      await transport.readVoid(
        th()[":id"].goal.$post({
          param: { id: threadId },
          json: { ...(status ? { status } : {}), ...(objective ? { objective } : {}) },
        }),
      );
      return { ok: true };
    },
    context: async ({ threadId, signal }) =>
      transport.readJson(th()[":id"].context.$get({ param: { id: threadId } }, ...withSignal(signal))),
    timeline: async ({ threadId, signal, includeNestedRows, summaryOnly, segmentLimit, beforeAnchorSeq, beforeAnchorId, afterSequence }) => {
      const query: ThreadTimelineQuery = {
        ...(includeNestedRows !== undefined ? { includeNestedRows } : {}),
        ...(summaryOnly !== undefined ? { summaryOnly } : {}),
        ...(segmentLimit !== undefined ? { segmentLimit } : {}),
        ...(beforeAnchorSeq !== undefined ? { beforeAnchorSeq } : {}),
        ...(beforeAnchorId !== undefined ? { beforeAnchorId } : {}),
        ...(afterSequence !== undefined ? { afterSequence } : {}),
      };
      return transport.readJson(th()[":id"].timeline.$get({ param: { id: threadId }, query }, ...withSignal(signal)));
    },
    timelineTurnSummaryDetails: async ({ threadId, turnId, sourceSeqStart, sourceSeqEnd, beforeCursor, signal }) =>
      transport.readJson(
        th()[":id"].timeline["turn-summary-details"].$get(
          {
            param: { id: threadId },
            query: {
              turnId,
              sourceSeqStart,
              sourceSeqEnd,
              ...(beforeCursor === undefined ? {} : { beforeCursor }),
            },
          },
          ...withSignal(signal),
        ),
      ),
    storageFiles: async ({ threadId, query, limit, signal }) =>
      transport.readJson(
        th()[":id"]["thread-storage"].files.$get({ param: { id: threadId }, query: { query, limit } }, ...withSignal(signal)),
      ),
    storageLocation: async ({ threadId, signal }) =>
      transport.readJson(th()[":id"]["thread-storage"].location.$get({ param: { id: threadId } }, ...withSignal(signal))),
    storagePaths: async ({ threadId, query, limit, includeFiles, includeDirectories, signal }) =>
      transport.readJson(
        th()[":id"]["thread-storage"].paths.$get(
          { param: { id: threadId }, query: { query, limit, includeFiles, includeDirectories } },
          ...withSignal(signal),
        ),
      ),
    unarchive: async ({ threadId, keepParent, withChildren }) =>
      transport.readJson(
        th()[":id"].unarchive.$post({
          param: { id: threadId },
          ...(keepParent || withChildren
            ? {
                query: {
                  ...(keepParent ? { keepParent: "true" as const } : {}),
                  ...(withChildren ? { withChildren: "true" as const } : {}),
                },
              }
            : {}),
        }),
      ),
    unpin: async ({ threadId }) => transport.readJson(th()[":id"].unpin.$post({ param: { id: threadId } })),
    update: async ({ threadId, title, sectionId, parentThreadId, providerId, model, idleSessionOnly, reasoningLevel, serviceTier, visibility, resend }) =>
      transport.readJson(
        th()[":id"].$patch({
          param: { id: threadId },
          json: { title, sectionId, parentThreadId, providerId, model, idleSessionOnly, reasoningLevel, serviceTier, visibility, resend },
        }),
      ),
    async wait(input) {
      const { pollIntervalMs, target, timeoutMs } = parseWaitOptions(input);
      const deadline = Date.now() + timeoutMs;
      let queuedGraceEnd: number | null = null;
      let refusedUntil = 0;

      while (true) {
        if (target.kind === "status") {
          const thread = await retryConnectionReset(
            deadline,
            () => get({ signal: input.signal, threadId: input.threadId }),
            refusedUntil,
          );
          const now = Date.now();
          refusedUntil = now + SERVER_RESTART_GRACE_MS;
          // A turn briefly reaches idle before a queued follow-up dispatches (#1111).
          const hasPendingFollowup =
            target.status === "idle" &&
            thread.status === "idle" &&
            (thread.queuedMessageCount > 0 || (thread.dispatchingMessageCount ?? 0) > 0);
          queuedGraceEnd = hasPendingFollowup ? (queuedGraceEnd ?? now + QUEUED_IDLE_GRACE_MS) : null;

          if (thread.status === target.status && (queuedGraceEnd === null || now >= Math.min(queuedGraceEnd, deadline))) {
            return { matched: true, target, thread, threadId: input.threadId };
          }
          if (target.status === "idle" && thread.status === "error") {
            throw new ThreadWaitUnreachableError({ currentStatus: thread.status, target, threadId: input.threadId });
          }
          if (now >= deadline) {
            throw new ThreadWaitTimeoutError({ target, threadId: input.threadId });
          }
          await pause(Math.min(pollIntervalMs, deadline - now, (queuedGraceEnd ?? deadline) - now));
          continue;
        }

        // Cap each long-poll below the proxy deadline to leave headroom for transit and a busy host (#2446).
        const matchedEvent = await retryConnectionReset(
          deadline,
          () =>
            events.wait({
              signal: input.signal,
              threadId: input.threadId,
              type: target.eventType,
              waitMs: String(
                Math.floor(
                  Math.min(
                    Math.max(0, deadline - Date.now()),
                    EVENT_LONG_POLL_MAX_MS,
                  ),
                ),
              ),
            }),
          refusedUntil,
        );
        refusedUntil = Date.now() + SERVER_RESTART_GRACE_MS;
        if (matchedEvent !== null) {
          return { event: matchedEvent, matched: true, target, threadId: input.threadId };
        }
        if (Date.now() >= deadline) {
          throw new ThreadWaitTimeoutError({ target, threadId: input.threadId });
        }
        await pause(pollIntervalMs);
      }
    },
  };
}
