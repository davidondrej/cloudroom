// Single adapter isolating Cloudroom's server logic from host thread/plugin/system internals.
// No other module in the Cloudroom command stack may import from ../threads/, ../plugins/, or ../system/.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { and, desc, eq, gt, inArray, isNull, max, notInArray, sql } from "drizzle-orm";
import {
  createThread,
  deleteQueuedThreadMessage,
  events,
  findLastCompletedRootStoredTurn,
  getAppSettings,
  getProject,
  getQueuedThreadMessage,
  getThread,
  getThreadExecutionOverride,
  isThreadQueueAutoSendPaused,
  listQueuedThreadMessages,
  pinThread,
  setThreadExecutionOverride,
  threads,
  updateThread,
  type DbQueryConnection,
  type DbTransaction,
} from "@cloudroom/db";
import { threadScope, THREAD_CONTEXT_CLEAR_OPERATION, THREAD_HARNESS_SWITCH_OPERATION, type EnvironmentChangeKind, type PromptInput, type ReasoningLevel, type Thread, type ThreadChangeKind, type ThreadEventTurnStatus, type ThreadEventType } from "@cloudroom/domain";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import { failureIssue } from "./thread-access.js";
import type { CreditRefundNotice } from "./sandboxes.js";
import type { AppDeps, LoggedPendingInteractionWorkSessionDeps, LoggedWorkSessionDeps } from "../../types.js";
import { createKeyedLock } from "../lib/async-deduper.js";
import { announceCloudTurnFailed, cloudTurnsElsewhere, emitPluginMessageCancelled, emitPluginThreadCreated } from "../plugins/plugin-thread-events.js";
import { pruneThreadEventHistory } from "../system/event-pruning.js";
import { firstAgentThreadId } from "../system/first-agent.js";
import { reserveRepeatedMessageSend } from "../threads/repeated-message-guard.js";
import type { createThreadFromRequest } from "../threads/thread-create.js";
import {
  cloudPluginInstructions,
  cloudroomSystemPrompt,
  dueCustomInstructions,
  markCustomInstructionsLost,
  ORGANIZATION_PLUGIN_INSTRUCTIONS_HEADER,
  prepareCloudInstructionInput,
  resolveCustomInstructions,
  SLASH_COMMAND,
} from "../threads/custom-instructions.js";
import { getLeadingAgentOnlyInput, resolveDeferredFirstTurnContext } from "../threads/deferred-first-turn-context.js";
import { buildSuggestedBranchName } from "../threads/thread-create-helpers.js";
import { getLastThreadOutput, getTurnOutputs } from "../threads/thread-data.js";
import { threadBusyMessage } from "../threads/thread-context-mutation-guard.js";
import { failureHold, loadFailedTurn } from "../threads/turn-failed.js";
import { isRepeatedChildReport, rememberChildReport, type ChildTurnReport } from "../threads/child-thread-notifications.js";
import { appendClientTurnEvent, appendThreadEvent, getLastExecutionOptions } from "../threads/thread-events.js";
import { copyForkSourceHistory } from "../threads/thread-fork-history.js";
import { inferThreadMetadata, queueThreadTitle } from "../threads/thread-metadata-inference.js";
import { assertValidParentThread, isParentNotifiableChildThread } from "../threads/thread-parent.js";
import { buildThreadStatusChangeMetadata } from "../threads/thread-runtime-display.js";
import { deriveTitleFallback, shouldGenerateThreadTitle } from "../threads/title-generation.js";
import { messagesFromRows, threadMessageRows, type ThreadMessage } from "../threads/thread-transcript.js";
import { toListedThreadQueuedMessages, toThreadQueuedMessage } from "../threads/thread-queued-messages.js";
import { resolvePluginProviderEnv } from "../plugins/plugin-agent-contributions.js";
import { withPluginContext } from "../plugins/plugin-mentions.js";
import { cloudPromptLimit, hashedRequestId } from "./protocol.js";
import { binding, type Command } from "./store.js";

export type CloudHostDeps = Pick<AppDeps, "db" | "hub" | "config" | "providerRegistry">
  & Partial<LoggedWorkSessionDeps>
  & Partial<Pick<AppDeps, "pendingInteractions">>;

export interface HostHooks {
  teleportRecovery?: () => void;
  /** An agent archived this thread, so every thread under it stops and goes too (ADR 20261230-085909). `websiteHasIt`:
   *  the website already has this thread archived. */
  archiveRequest?: (threadId: string, websiteHasIt?: boolean) => void;
  /** `failureReason`: Core's error on a failed turn's receipt (#2513). `edits`: how a Local parent takes the child's edits. */
  childTurnEnded?: (child: Thread & { parentThreadId: string }, status: ThreadEventTurnStatus, failureReason?: string, turnId?: string, edits?: string) => void;
  moveRequest?: (threadId: string, project: string) => void;
  teleportLocalRequest?: (threadId: string, options?: { expired?: boolean }) => void;
  /** A Cloud child that hasn't started after 10 minutes, and why, for its parent on this computer (ADR 20261128-121637).
   *  `queued` runs once the parent's notice is sent or durably queued (#3574). */
  childNotStarted?: (threadId: string, reason: string, queued?: () => void) => void;
  /** A Cloud child's `thread tell --parent` for its parent on this computer, sent like a Local child's tell. */
  childTold?: (parent: Thread, childId: string, text: string, queue: boolean) => Promise<unknown>;
}

export { createKeyedLock };
export { TELEMETRY_ID_FILE_NAME } from "../system/telemetry.js";
export { forgetSentMessage } from "../system/first-response-telemetry.js";
export { defuseInstructions, SLASH_COMMAND } from "../threads/custom-instructions.js";

/** Threads made by importing old chats. They are not agents the user started (ADR 20261102-073449). */
export const importedThreadIds = async (deps: Pick<AppDeps, "config">): Promise<string[]> => [
  ...new Set(
    (
      await Promise.all(
        ["session-imports.json", "bb-imports.json"].map((name) =>
          readFile(join(deps.config.dataDir, name), "utf8").then(
            (text) => Object.values(JSON.parse(text) as Record<string, string>),
            () => [],
          ),
        ),
      )
    ).flat(),
  ),
];

export class CloudHostBridge {
  readonly hooks: HostHooks = {};
  /** Threads whose change being applied came from Core or the website, so it isn't sent back. */
  private readonly quiet = new Set<string>();
  private readonly recordedRefunds = new Set<string>();
  private recent: { at: number; local: number; cloud: number } | null = null;

  constructor(readonly deps: CloudHostDeps) {}

  get db() { return this.deps.db; }
  get config() { return this.deps.config; }
  get logger() { return this.deps.logger; }
  get liveStreamBuffer() { return this.deps.liveStreamBuffer; }
  get cloudHistoryCache() { return this.deps.cloudHistoryCache; }

  /** Background sandbox work never blocks the user, but its failures must reach the log. */
  warn(message: string, error: unknown, fields: Record<string, unknown> = {}): void {
    this.deps.logger?.warn({ ...fields, error: error instanceof Error ? error.message : String(error) }, message);
  }

  recordDeepapiChoice(threadId: string, operationId: string, message: string) {
    const thread = this.getThread(threadId);
    if (!thread || thread.deletedAt !== null) return;
    appendThreadEvent(this.deps, {
      type: "system/operation", scope: threadScope(), threadId, environmentId: thread.environmentId,
      data: { operation: "deepapi_choice", operationId, status: "completed", message },
    });
  }

  /** Appends each unseen automatic credit refund once as a quiet `system/operation` row in its thread timeline. */
  recordCreditRefunds(refunds: readonly CreditRefundNotice[]) {
    for (const refund of refunds) {
      if (this.recordedRefunds.has(refund.id)) continue;
      try {
        const thread = this.getThread(refund.thread_id);
        if (!thread || thread.deletedAt !== null) continue;
        const operationId = `credit-refund:${refund.id}`;
        const exists = Boolean(
          this.deps.db
            .select({ id: events.id })
            .from(events)
            .where(
              and(
                eq(events.threadId, refund.thread_id),
                eq(events.type, "system/operation"),
                sql`json_extract(${events.data}, '$.operationId') = ${operationId}`,
              ),
            )
            .limit(1)
            .get(),
        );
        if (!exists) {
          const unit = refund.credits === 1 ? "credit" : "credits";
          appendThreadEvent(this.deps, {
            type: "system/operation",
            scope: threadScope(),
            threadId: refund.thread_id,
            environmentId: thread.environmentId,
            data: {
              operation: "credit_refund",
              operationId,
              status: "completed",
              message: `${refund.reason} · ${refund.credits.toLocaleString("en-US")} ${unit} refunded`,
              metadata: {
                creditRefund: {
                  id: refund.id,
                  kind: refund.kind,
                  reason: refund.reason,
                  credits: refund.credits,
                  detail: refund.detail,
                  at: refund.at,
                },
              },
            },
          });
        }
        if (this.recordedRefunds.size >= 500) this.recordedRefunds.clear();
        this.recordedRefunds.add(refund.id);
      } catch (error) {
        this.warn("Failed to record credit refund notice", error, { refundId: refund.id, threadId: refund.thread_id });
      }
    }
  }

  getThread(threadId: string, db: DbQueryConnection = this.deps.db) { return getThread(db, threadId); }
  requireActiveSender(threadId: string): void {
    const sender = this.deps.db.select({ archivedAt: threads.archivedAt, deletedAt: threads.deletedAt }).from(threads).where(eq(threads.id, threadId)).get();
    if (!sender || sender.archivedAt !== null || sender.deletedAt !== null) throw new ApiError(409, "thread_inactive", "The sending thread is no longer active.");
  }
  getProject(projectId: string) { return getProject(this.deps.db, projectId); }
  getAppSettings() { return getAppSettings(this.deps.db); }
  getExecutionOverride(threadId: string) { return getThreadExecutionOverride(this.deps.db, threadId); }

  setExecutionOverride(input: Parameters<typeof setThreadExecutionOverride>[1], db: DbQueryConnection = this.deps.db) {
    return setThreadExecutionOverride(db, input);
  }

  createThread(tx: DbTransaction, input: Parameters<typeof createThread>[2]) {
    return createThread(tx, this.deps.hub, input);
  }

  updateThread(db: DbQueryConnection, threadId: string, patch: Parameters<typeof updateThread>[3]) {
    return updateThread(db, this.deps.hub, threadId, patch);
  }

  pinThread(threadId: string) {
    return pinThread(this.deps.db, this.deps.hub, { threadId });
  }

  onThreadWatched(listener: (threadId: string) => void): () => void {
    return this.deps.hub.onThreadWatched(listener);
  }

  /** Whether any of the thread's history is shown here yet. */
  hasShownEvents(threadId: string): boolean {
    return Boolean(this.deps.db.select({ id: events.id }).from(events).where(eq(events.threadId, threadId)).limit(1).get());
  }

  hasCompletedRootTurn(threadId: string): boolean {
    return Boolean(findLastCompletedRootStoredTurn(this.deps.db, { threadId }));
  }

  /** A thread's newest `limit` user messages and agent replies, for another thread's agent (ADR 0286). */
  recentMessages(threadId: string, limit: number): { messages: ThreadMessage[]; cut: boolean } {
    const rows = threadMessageRows(this.deps.db, threadId, { newest: limit + 1 }, this.deps.historyStore);
    return { messages: messagesFromRows(rows.slice(-limit)), cut: rows.length > limit };
  }

  /** Why a failed thread failed, only while it is in error: from its failed attempt's codes alone, never an error's
   *  words, which can carry the provider's raw output and secrets (#3195). */
  failure(thread: Thread): string | null {
    if (thread.status !== "error") return null;
    const after = loadFailedTurn(this.deps.db, thread.id)?.requestSequence ?? 0;
    const rows = this.deps.db
      .select({ type: events.type, data: events.data })
      .from(events)
      .where(and(
        eq(events.threadId, thread.id),
        gt(events.sequence, after),
        inArray(events.type, ["provider/error", "system/error", "client/turn/rejected", "system/thread/interrupted", "turn/completed"]),
      ))
      .orderBy(desc(events.sequence))
      .limit(20)
      .all();
    const specific: unknown[] = [];
    let hasProviderError = false, hasCommandFailed = false, hasTurnFailed = false;
    const seen = new Set<string>();
    const providerCodes = (info: unknown): unknown[] => {
      if (!info || typeof info !== "object") return [];
      const { category, providerCode, httpStatusCode } = info as { category?: unknown; providerCode?: unknown; httpStatusCode?: unknown };
      const refined = providerCode === "modelNotFound" || providerCode === "model_not_found" || providerCode === "llamacpp_disconnected" ? providerCode : undefined;
      const http = typeof httpStatusCode === "number" ? `http-${httpStatusCode}` : undefined;
      const authHttp = http === "http-401" || http === "http-403" ? http : undefined;
      return [refined, authHttp, category, providerCode, http];
    };
    for (const row of rows) {
      let data: Record<string, unknown> | null = null;
      try { data = JSON.parse(row.data) as Record<string, unknown>; } catch { continue; }
      if (!data) continue;
      if (row.type === "provider/error") {
        if (data.willRetry === true || seen.has("provider/error")) continue;
        seen.add("provider/error");
        specific.push(...providerCodes(data.errorInfo));
        hasProviderError = true;
      } else if (row.type === "system/error") {
        if (data.code === "provider_reconnect" || seen.has("system/error")) continue;
        seen.add("system/error");
        if (data.cause !== "command_failed") specific.push(data.cause);
        if (data.code !== "thread_command_failed") specific.push(data.code);
        if (data.cause === "command_failed" || data.code === "thread_command_failed") hasCommandFailed = true;
      } else if (row.type === "system/thread/interrupted" && !seen.has("system/thread/interrupted")) {
        seen.add("system/thread/interrupted");
        specific.push(data.cause, data.reason);
      } else if (row.type === "client/turn/rejected" && !seen.has("client/turn/rejected")) {
        seen.add("client/turn/rejected");
        specific.push(data.reason);
      } else if (row.type === "turn/completed" && data.status === "failed" && !seen.has("turn/completed")) {
        seen.add("turn/completed");
        hasTurnFailed = true;
      }
    }
    return failureIssue([
      ...specific,
      hasProviderError && "provider-error",
      hasCommandFailed && "command-failed",
      hasTurnFailed && "turn-failed",
    ]);
  }

  /** The visible Local threads whose title holds `search`, newest first. */
  localThreads(search: string, archived: boolean, limit: number) {
    const words = `%${search.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
    return this.deps.db.select({ id: threads.id, title: threads.title, titleFallback: threads.titleFallback, status: threads.status, parent: threads.parentThreadId, archivedAt: threads.archivedAt })
      .from(threads)
      .where(and(eq(threads.executionTarget, "local"), eq(threads.visibility, "visible"), isNull(threads.deletedAt), archived ? undefined : isNull(threads.archivedAt),
        sql`lower(coalesce(${threads.title}, ${threads.titleFallback}, '')) like ${words} escape '\\'`))
      .orderBy(desc(threads.updatedAt)).limit(limit).all();
  }

  /** A Cloud agent's message to a Local thread, labeled with its sender like any agent message (ADR 0286). A queued
   *  one says what it waits for, or that a person must release it (#3184). */
  async tellLocal(target: Thread, text: string, senderThreadId: string, mode: "queue" | "steer" | "auto"): Promise<{ state: string; status?: string; queuedMessageId?: string }> {
    const [{ acceptThreadSendRequest }, { describeCoreWait }] = await Promise.all([import("../threads/thread-send-request.js"), import("../threads/queued-messages.js")]);
    const sent = await acceptThreadSendRequest(this.deps as LoggedPendingInteractionWorkSessionDeps, {
      thread: target, payload: { input: [{ type: "text", text, mentions: [] }], mode: mode === "steer" ? "steer-if-active" : mode === "auto" ? "auto" : "queue-if-active", senderThreadId },
    });
    if (sent.delivery !== "queued") return { state: sent.delivery };
    const held = sent.queuedMessage;
    if (held.pausedByStop) return { state: "queued", queuedMessageId: held.id, status: "Held: that thread's queue is paused (Stop or lost-turn recovery), so it waits until resumed or sent explicitly. Don't send it again." };
    const current = this.getThread(target.id) ?? target;
    if (held.waitingOn?.kind === "thread-busy" && failureHold(this.deps.db, current) === "sign-in") {
      return { state: "queued", queuedMessageId: held.id, status: "Held: its agent isn't signed in, or its login expired, so it waits until the user signs in. Don't send it again." };
    }
    // describeCoreWait speaks to the user; here the reader is the sending agent.
    const why = held.waitingOn?.kind === "interaction" ? "the thread is waiting for the user to answer a pending question" : describeCoreWait(held.waitingOn);
    return { state: "queued", queuedMessageId: held.id, status: `Queued on the user's computer, not delivered yet: ${why}. It goes once that clears.` };
  }

  /** Rate-limit Cloud-to-Cloud tells relayed through this computer. */
  reserveRepeatedTell(threadId: string, senderThreadId: string, text: string): () => void {
    return reserveRepeatedMessageSend(this.deps.db, {
      input: [{ type: "text", text, mentions: [] }],
      senderThreadId,
      threadId,
    });
  }

  /** Cloudroom's own note to a Local agent, unless it `heard` the same from its own command. */
  async noteLocal(threadId: string, text: string, heard: () => Promise<boolean>): Promise<void> {
    if (this.getThread(threadId)?.executionTarget !== "local" || await heard()) return;
    const { queueParentSystemMessage } = await import("../threads/parent-system-messages.js");
    await queueParentSystemMessage(this.deps as LoggedPendingInteractionWorkSessionDeps, {
      parentThreadId: threadId, input: [{ type: "text", text, mentions: [] }], systemMessageKind: "unlabeled", systemMessageSubject: null,
    });
  }

  queuedMessageCount(threadId: string): number {
    return listQueuedThreadMessages(this.deps.db, threadId).length;
  }

  queuedMessages(threadId: string) {
    const rows = listQueuedThreadMessages(this.deps.db, threadId);
    return { paused: isThreadQueueAutoSendPaused(this.deps.db, threadId), messages: toListedThreadQueuedMessages(this.deps.db, rows) };
  }

  deleteQueuedLocal(threadId: string, queuedMessageId: string): void {
    const row = getQueuedThreadMessage(this.deps.db, queuedMessageId);
    if (!row || row.threadId !== threadId) throw new ApiError(404, "invalid_request", "Queued message not found");
    if (row.claimedAt !== null) throw new ApiError(409, "invalid_request", "Queued message is already being sent");
    if (!deleteQueuedThreadMessage(this.deps.db, this.deps.hub, queuedMessageId)) throw new ApiError(404, "invalid_request", "Queued message not found");
    emitPluginMessageCancelled(toThreadQueuedMessage(row));
  }

  clearQueuedLocal(threadId: string): { deleted: string[]; count: number } {
    const rows = listQueuedThreadMessages(this.deps.db, threadId);
    const deleted: string[] = [];
    for (const row of rows) {
      if (!deleteQueuedThreadMessage(this.deps.db, this.deps.hub, row.id)) continue;
      emitPluginMessageCancelled(toThreadQueuedMessage(row));
      deleted.push(row.id);
    }
    return { deleted, count: deleted.length };
  }

  /** Stops a Local thread on this computer for a Cloud agent (same cleanup as `POST /threads/:id/stop`, ending processes like Local CLI stop). */
  async stopLocal(target: Thread): Promise<{ id: string; state: string; cancelledRetries?: number; note: string }> {
    const current = getThread(this.deps.db, target.id);
    if (!current || current.deletedAt) throw new ApiError(404, "thread_not_found", "Thread not found.");
    if (current.archivedAt) return { id: current.id, state: "archived", note: "That thread is archived, so nothing runs." };
    const [
      { resolveThreadHostCommandEnvironment },
      { cancelPendingThreadTeleport },
      { cancelRetriesForExplicitStop },
      { cancelDirectorySwitchContinue },
      { cancelInterruptedThreadStartInput },
      { isNoticeHeldByWorkflow },
      { appendThreadInterruptedEventInTransaction },
      { stopThreadForCurrentState },
      { teleports },
    ] = await Promise.all([
      import("../threads/thread-command-environment.js"),
      import("../threads/thread-teleport.js"),
      import("../threads/turn-retry.js"),
      import("../threads/thread-worktree-move.js"),
      import("../threads/thread-startup-store.js"),
      import("../threads/queued-messages.js"),
      import("../threads/thread-events.js"),
      import("../threads/thread-lifecycle.js"),
      import("./teleport.js"),
    ]);
    const deps = this.deps as LoggedPendingInteractionWorkSessionDeps;
    const environment = resolveThreadHostCommandEnvironment({ db: deps.db, thread: current });
    teleports(deps as AppDeps).abandon(current.id);
    cancelPendingThreadTeleport(deps.db, current.id);
    const cancelledRetries = cancelRetriesForExplicitStop(deps, current.id);
    cancelDirectorySwitchContinue(current.id);
    cancelInterruptedThreadStartInput(deps.db, current.id);
    if (current.status === "error" || (current.status === "idle" && isNoticeHeldByWorkflow(deps.db, current))) {
      deps.db.transaction((tx) => appendThreadInterruptedEventInTransaction(tx, { threadId: current.id, reason: "manual-stop", liveStreamBuffer: deps.liveStreamBuffer }));
      deps.hub.notifyThread(current.id, ["events-appended"], { eventTypes: ["system/thread/interrupted"] });
    }
    await stopThreadForCurrentState(deps, current, environment, { endProcesses: true });
    const after = getThread(deps.db, current.id);
    const state = after?.archivedAt ? "archived" : (after?.status ?? "idle");
    return { id: current.id, state, ...(cancelledRetries > 0 ? { cancelledRetries } : {}), note: "Stopped on the user's computer." };
  }

  lastCloudUpdatedAt(): number | null {
    return this.deps.db.select({ updated: max(threads.updatedAt) }).from(threads).where(eq(threads.executionTarget, "cloud")).get()?.updated ?? null;
  }

  findRunningChild(parentId: string) {
    return this.deps.db.select({ id: threads.id }).from(threads).where(and(
      eq(threads.parentThreadId, parentId),
      isNull(threads.archivedAt),
      isNull(threads.deletedAt),
      notInArray(threads.status, ["idle", "error"]),
    )).get();
  }

  /** Threads the user started in the last 30 days, by where they run: it tells who mostly uses Local (ADR 20261111-222458).
   *  Imports, subagents, hidden threads, and plugin runs don't count. Counted at most every 5 minutes. */
  async recentThreads(): Promise<{ local: number; cloud: number }> {
    if (!this.recent || Date.now() - this.recent.at >= 5 * 60_000) {
      // The first agent is a thread Cloudroom started, not the user (ADR 20261111-220912).
      const skipped = [...await importedThreadIds(this.deps), firstAgentThreadId(this.deps.db) ?? []].flat();
      const rows = this.deps.db.select({ target: threads.executionTarget, n: sql<number>`count(*)` }).from(threads)
        .where(and(
          isNull(threads.parentThreadId),
          isNull(threads.originPluginId),
          eq(threads.visibility, "visible"),
          gt(threads.createdAt, Date.now() - 30 * 86_400_000),
          skipped.length ? notInArray(threads.id, skipped) : undefined,
        ))
        .groupBy(threads.executionTarget).all();
      const count = (target: "local" | "cloud") => rows.find((row) => row.target === target)?.n ?? 0;
      this.recent = { at: Date.now(), local: count("local"), cloud: count("cloud") };
    }
    return { local: this.recent.local, cloud: this.recent.cloud };
  }

  nativeRewindBefore(threadId: string, expectedRequestSequence?: number): string | undefined {
    const row = this.deps.db.select({ sequence: events.sequence, data: events.data }).from(events)
      .where(and(eq(events.threadId, threadId), eq(events.type, "client/turn/requested"), expectedRequestSequence === undefined ? undefined : eq(events.sequence, expectedRequestSequence)))
      .orderBy(desc(events.sequence)).get();
    if (!row) throw new ApiError(409, "invalid_request", "The selected message is no longer available");
    const switched = this.deps.db.select({ sequence: events.sequence }).from(events)
      .where(and(
        eq(events.threadId, threadId),
        eq(events.type, "system/operation"),
        sql`json_extract(${events.data}, '$.operation') IN (${THREAD_HARNESS_SWITCH_OPERATION}, ${THREAD_CONTEXT_CLEAR_OPERATION})`,
        sql`json_extract(${events.data}, '$.status') = 'completed'`,
      ))
      .orderBy(desc(events.sequence)).limit(1).get()?.sequence ?? 0;
    if (row.sequence < switched) throw new ApiError(409, "invalid_request", "Messages before a context clear or harness switch cannot be edited");
    const requestId = JSON.parse(row.data).requestId;
    if (typeof requestId !== "string") throw new ApiError(409, "invalid_request", "The selected message is not an editable user turn");
    const checkpoints = this.deps.db.select({ data: events.data }).from(events)
      .where(and(eq(events.threadId, threadId), eq(events.type, "system/operation"), gt(events.sequence, switched))).all();
    for (const checkpoint of checkpoints.reverse()) {
      try {
        const data = JSON.parse(checkpoint.data) as { operation?: string; metadata?: { id?: string; request_id?: string | null } };
        if (data.operation !== "checkpoint" || typeof data.metadata?.id !== "string" || typeof data.metadata.request_id !== "string") continue;
        if (hashedRequestId(data.metadata.request_id) === requestId) return data.metadata.id;
      } catch { /* ignore malformed checkpoint rows */ }
    }
    // Older Cloud ACP turns predating turn checkpoints still carry their Core request ID on turn/input/accepted.
    if (getThread(this.deps.db, threadId)?.providerId.startsWith("acp-")) {
      const accepted = this.deps.db.select({ turnId: events.turnId }).from(events)
        .where(and(eq(events.threadId, threadId), eq(events.type, "turn/input/accepted"), gt(events.sequence, switched), sql`json_extract(${events.data}, '$.clientRequestId') = ${requestId}`))
        .orderBy(desc(events.sequence)).limit(1).get();
      if (accepted?.turnId) return accepted.turnId;
    }
    throw new ApiError(409, "invalid_request", "A native rewind checkpoint is not available for this message");
  }

  hasContextClear(threadId: string, operationId: string): boolean {
    return Boolean(this.deps.db.select({ id: events.id }).from(events).where(and(
      eq(events.threadId, threadId),
      eq(events.type, "system/operation"),
      sql`json_extract(${events.data}, '$.operation') = ${THREAD_CONTEXT_CLEAR_OPERATION}`,
      sql`json_extract(${events.data}, '$.operationId') = ${operationId}`,
    )).limit(1).get());
  }

  quietly<T>(threadId: string | null, apply: () => T): T {
    const key = threadId ?? "*", held = this.quiet.has(key);
    this.quiet.add(key);
    try { return apply(); } finally { if (!held) this.quiet.delete(key); }
  }

  onThreadChanged(handler: (threadId: string, changes: readonly ThreadChangeKind[]) => void): void {
    this.deps.hub.onThreadChanged((threadId, changes) => {
      if (this.quiet.has(threadId) || this.quiet.has("*")) return;
      handler(threadId, changes);
    });
  }

  watching(threadId: string): boolean { return this.deps.hub.watching(threadId); }

  notifyThread(threadId: string, changes: ThreadChangeKind[], meta?: Record<string, unknown>): void {
    this.deps.hub.notifyThread(threadId, changes, meta);
  }

  notifyEnvironment(environmentId: string, changes: EnvironmentChangeKind[]): void {
    this.deps.hub.notifyEnvironment(environmentId, changes);
  }

  notifyStatus(threadId: string, eventTypes: ThreadEventType[], stateChanged: boolean, queueChanged: boolean): void {
    const thread = getThread(this.deps.db, threadId);
    if (!thread) return;
    const changes: ThreadChangeKind[] = [
      ...(eventTypes.length ? ["events-appended" as const] : []),
      ...(stateChanged ? ["status-changed" as const] : []),
      ...(stateChanged && queueChanged ? ["queue-changed" as const] : []),
    ];
    if (!changes.length) return;
    this.deps.hub.notifyThread(threadId, changes, {
      ...(stateChanged ? buildThreadStatusChangeMetadata(this.deps, thread) : {}),
      ...(eventTypes.length ? { eventTypes } : {}),
    });
  }

  async waitUntil(threadId: string, done: () => boolean, ms: number): Promise<boolean> {
    for (const deadline = Date.now() + ms; !done();) {
      if (deadline <= Date.now()) return false;
      const waiter = this.deps.hub.registerThreadEventWaiter(threadId, deadline - Date.now());
      if (done()) waiter.cancel();
      else await waiter.promise;
    }
    return true;
  }

  pruneEvents(mode: "idle" | "archived", threadId: string): void {
    pruneThreadEventHistory(this.deps, {
      deferResolvedItemDeltas: true,
      mode,
      threadId,
    });
  }

  emitThreadCreated(thread: Thread): void { emitPluginThreadCreated(thread); }

  announceTurnFailed(threadId: string): void { announceCloudTurnFailed(threadId); }

  markTurnElsewhere(threadId: string, elsewhere: boolean): void {
    if (elsewhere) cloudTurnsElsewhere.add(threadId);
    else cloudTurnsElsewhere.delete(threadId);
  }

  snapshotSystemPrompt(
    db: DbQueryConnection,
    thread: Pick<Thread, "id" | "projectId" | "providerId">,
    sandboxes: { vpsConnected: boolean; currentPlan(): string | null },
    projectNote: string | undefined,
    ownCore = false,
  ) {
    const context = { threadId: thread.id, projectId: thread.projectId };
    const system_prompt = [
      cloudroomSystemPrompt(this.deps.db, "cloud", { vps: sandboxes.vpsConnected, ownCore, uncensored: thread.providerId === "uncensored", free: !ownCore && sandboxes.currentPlan() === "free" }),
      cloudPluginInstructions(db, context, { organization: ownCore ? "include" : "exclude" }),
      projectNote,
    ].filter(Boolean).join("\n\n") || undefined;
    return { system_prompt, ...(!ownCore && { org_prompt_deferred: true }) };
  }

  organizationInstructions(threadId: string, projectId: string): string | undefined {
    return cloudPluginInstructions(this.deps.db, { threadId, projectId }, { organization: "only" });
  }

  hasOrganizationInstructions(systemPrompt: string | undefined): boolean {
    return Boolean(systemPrompt?.includes(ORGANIZATION_PLUGIN_INSTRUCTIONS_HEADER));
  }

  resolvePluginMentions(input: PromptInput[], threadId?: string, senderThreadId?: string): Promise<PromptInput[]> { return withPluginContext(input, threadId, senderThreadId); }

  prepareInstructionInput(prompt: { text: string; content?: unknown }, customInstructions: string, limit: number) {
    return prepareCloudInstructionInput(prompt, customInstructions, limit);
  }

  snapshotInstructions(db: DbQueryConnection, thread: Pick<Thread, "id" | "projectId" | "providerId">, action: Command["command"], input: object): object {
    if (!["prompt", "edit", "steer", "rewind"].includes(action)) return input;
    const prompt = z.object({ text: z.string(), content: z.unknown().optional() }).parse(
      action === "rewind" && "replacement" in input ? input.replacement : input,
    );
    const context = { threadId: thread.id, projectId: thread.projectId, experimental_execution: { providerId: thread.providerId, model: binding(db, thread.id)?.model ?? null } };
    // Checked with the instructions even when this message won't carry them. The core's real limit is checked again on send.
    prepareCloudInstructionInput(prompt, resolveCustomInstructions(context), cloudPromptLimit(null));
    // An edit replaces a queued message and a rewind drops later ones, either of which may have carried them.
    const fresh = action === "edit" || action === "rewind";
    if (SLASH_COMMAND.test(prompt.text)) {
      if (fresh) markCustomInstructionsLost(db, thread.id);
      return { ...input, customInstructions: "" };
    }
    return { ...input, customInstructions: dueCustomInstructions(db, context, fresh) };
  }

  markInstructionsLost(db: DbQueryConnection, threadId: string): void { markCustomInstructionsLost(db, threadId); }

  assertValidParent(parentThreadId: string, cloudChild: boolean): void {
    assertValidParentThread(this.deps, { parentThreadId, cloudChild });
  }

  isParentNotifiableChild(thread: Thread): thread is Thread & { parentThreadId: string } {
    return isParentNotifiableChildThread(thread);
  }

  deriveTitleFallback(input: PromptInput[]) { return deriveTitleFallback(input); }
  shouldGenerateTitle(input: PromptInput[]) { return shouldGenerateThreadTitle(input); }
  queueTitle(tx: DbTransaction, threadId: string, input: PromptInput[]) { queueThreadTitle(tx, threadId, input); }
  suggestedBranchName(title: string | null, threadId: string) { return buildSuggestedBranchName({ branchPrefix: "room/", title, threadId }); }
  getLastOutput(threadId: string, turnId?: string) { return getLastThreadOutput(this.deps.db, threadId, turnId, turnId !== undefined); }
  getTurnOutputs(threadId: string, turnId: string) { return getTurnOutputs(this.deps.db, threadId, turnId); }
  isRepeatedChildReport(report: ChildTurnReport) { return isRepeatedChildReport(this.deps.db, report); }
  rememberChildReport(report: ChildTurnReport) { rememberChildReport(this.deps.db, report); }
  getLastExecutionOptions(threadId: string) { return getLastExecutionOptions(this.deps, threadId); }
  leadingAgentOnlyInput(content: PromptInput[]) { return getLeadingAgentOnlyInput(content); }
  deferredFirstTurnContext(thread: Thread) { return resolveDeferredFirstTurnContext(this.deps.db, thread); }
  /** Why sends wait while a change that named itself, such as a project move, holds the thread. */
  busyMessage(threadId: string) { return threadBusyMessage(threadId); }

  copyForkHistory(fork: Thread, sourceThreadId: string, endSequence: number): void {
    copyForkSourceHistory(this.deps, { fork, history: { kind: "thread", sourceThreadId, endSequence } });
  }

  seedSideChatTurn(args: { threadId: string; senderThreadId: string; input: PromptInput[]; model: string; reasoningLevel: ReasoningLevel }): void {
    appendClientTurnEvent(this.deps, {
      type: "client/turn/requested",
      threadId: args.threadId,
      environmentId: null,
      input: args.input,
      initiator: "agent",
      senderThreadId: args.senderThreadId,
      requestMethod: "thread/start",
      source: "spawn",
      target: { kind: "thread-start" },
      execution: {
        source: "client/turn/requested",
        model: args.model,
        reasoningLevel: args.reasoningLevel,
        permissionMode: "full",
        serviceTier: "default",
      },
    });
  }

  canInferMetadata(): boolean { return Boolean(this.deps.logger && this.deps.aiServices); }

  inferMetadata(args: { input: PromptInput[]; provisioningId: string; threadId: string }): Promise<unknown> {
    return inferThreadMetadata(this.deps as LoggedWorkSessionDeps, { ...args, writeTranscript: false });
  }

  async createAgentForkThread(request: Parameters<typeof createThreadFromRequest>[1]): Promise<Thread> {
    const { createThreadFromRequest } = await import("../threads/thread-create.js");
    return createThreadFromRequest(this.deps as Parameters<typeof createThreadFromRequest>[0], request);
  }
}

/** The Auto-compact plugin's Claude window for a Cloud prompt: >= 100k to set, 0 to clear, undefined on lookup error. */
export async function resolveClaudeAutoCompactWindowForCloud(
  threadId: string,
  projectId: string | undefined,
  model: string,
  warn: (message: string, error: unknown, meta?: Record<string, unknown>) => void,
): Promise<number | undefined> {
  try {
    const entries = await resolvePluginProviderEnv({
      providerId: "claude-code",
      pluginId: "auto-compact",
      context: { hostId: "", threadId, ...(projectId ? { projectId } : {}), ...(model ? { model } : {}) },
    });
    const raw = entries.find((entry) => entry.name === "CLAUDE_CODE_AUTO_COMPACT_WINDOW")?.value;
    const parsed = typeof raw === "string" ? Number(raw) : NaN;
    return Number.isInteger(parsed) && parsed >= 100_000 ? parsed : 0;
  } catch (error: unknown) {
    warn("Could not resolve Claude auto-compact window for Cloud prompt", error, { threadId, model });
    return undefined;
  }
}
