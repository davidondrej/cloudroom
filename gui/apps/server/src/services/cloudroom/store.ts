import { and, desc, eq, exists, getTableColumns, gt, inArray, isNull, like, ne, or, sql } from "drizzle-orm";
import { cloudroomCommands, cloudroomThreads, events, projects, statusTransitionNeedsAttention, threads, threadPluginMetadata, type DbQueryConnection } from "@cloudroom/db";
import { reasoningLevelSchema, type ProjectCopyProgress, type TeleportLocalStep } from "@cloudroom/domain";
import { cloudTurnsElsewhere, emitPluginThreadStatusEntered } from "../plugins/plugin-thread-events.js";
import { noteTurnFailed, type CloudFailure } from "../system/auth-failure-telemetry.js";
import { CORE_PLAN_LIMIT, notePlanLimit, notePlanLimitEnded, notePlanLimitStatus } from "../system/plan-limit-telemetry.js";
import { SANDBOX_PREFIX } from "./sandboxes.js";

export type TeleportProgress = {
  id: string; owner: string; phase: "checking" | "stopping" | "uploading" | "running" | "complete" | "cancelled" | "error" | "cancelling";
  completed: number; total: number; error?: string; cloudStarted?: boolean;
  /** Bytes sent and to send in this stage (the chat text until Cloud starts, then every file), and bytes a second. */
  sent?: number; bytes?: number; rate?: number;
};
/** Every Core session state (core/docs/api.md) and the thread status it shows. A state missing here is newer than
 *  this app: `statusOf` answers null and the thread keeps its status. */
const CORE_STATUS = {
  pending: "pending", waiting_for_files: "pending",
  starting: "starting", resuming: "starting",
  starting_turn: "active", running: "active",
  interrupting: "stopping", closing: "stopping",
  failed: "error", process_lost: "error",
  idle: "idle", sleeping: "idle", suspended: "idle", rewinding: "idle", closed: "idle", saved_history_only: "idle",
} as const satisfies Record<string, typeof threads.$inferSelect["status"]>;
export const coreStates = Object.keys(CORE_STATUS);
/** Core's own account of a failed Cloud thread, for telemetry when the harness left no error. */
export function coreFailure(state: string, data: Record<string, unknown>): CloudFailure {
  return { category: data.out_of_memory === true ? "out-of-memory" : state === "process_lost" ? "process-lost" : "harness-failed", message: typeof data.reason === "string" ? data.reason : null };
}
export function statusOf(state: string): typeof threads.$inferSelect["status"] | null {
  return Object.hasOwn(CORE_STATUS, state) ? CORE_STATUS[state as keyof typeof CORE_STATUS] : null;
}
/** The session's agent is gone for good: it failed, lost its process, or was closed. */
export const isDead = (state: string) => state === "failed" || state === "process_lost" || state === "closed";

const teleportNamespace = "cloudroom.teleport";
export function teleportProgress(db: DbQueryConnection, threadId: string): TeleportProgress | null {
  const row = db.select({ value: threadPluginMetadata.metadataJson }).from(threadPluginMetadata)
    .where(and(eq(threadPluginMetadata.threadId, threadId), eq(threadPluginMetadata.pluginId, teleportNamespace))).get();
  return row ? JSON.parse(row.value) as TeleportProgress : null;
}
export const localTeleports = new Map<string, TeleportLocalStep>();
export function teleportBlocked(db: DbQueryConnection, threadId: string): boolean {
  const progress = teleportProgress(db, threadId);
  return Boolean(progress && !["checking", "complete", "cancelled"].includes(progress.phase));
}
/** Children stay in "stopping" until completion or cancellation. Only the owner records failures and retries. */
export function teleportFailure(db: DbQueryConnection, threadId: string, progress = teleportProgress(db, threadId)): string | null {
  if (!progress) return null;
  const owner = progress.owner !== threadId && progress.phase === "stopping" ? teleportProgress(db, progress.owner) : progress;
  if (owner?.id !== progress.id || owner.phase !== "error") return null;
  return `Teleport failed. Run room-cli cloud teleport ${progress.owner} to retry, or ${owner.cloudStarted ? "use Stop on that thread" : "add --cancel"}.`;
}
export function saveTeleportProgress(db: DbQueryConnection, threadId: string, value: TeleportProgress): void {
  db.insert(threadPluginMetadata).values({ threadId, pluginId: teleportNamespace, metadataJson: JSON.stringify(value) })
    .onConflictDoUpdate({ target: [threadPluginMetadata.threadId, threadPluginMetadata.pluginId], set: { metadataJson: JSON.stringify(value) } }).run();
}
/** What a timed-out request says. Older apps paused a transfer on it; it is retried now (#751). */
export const TIMED_OUT = "Cloudroom request cancelled or timed out";
/** Unfinished transfers to resume, including one an older app paused on a timeout. */
export function pendingTeleports(db: DbQueryConnection): { threadId: string; progress: TeleportProgress }[] {
  return db.select({ threadId: threadPluginMetadata.threadId, value: threadPluginMetadata.metadataJson }).from(threadPluginMetadata)
    .where(eq(threadPluginMetadata.pluginId, teleportNamespace)).all()
    .map(row => ({ threadId: row.threadId, progress: JSON.parse(row.value) as TeleportProgress }))
    .filter(row => row.threadId === row.progress.owner && (!["complete", "cancelled", "error"].includes(row.progress.phase) || (row.progress.phase === "error" && row.progress.error === TIMED_OUT)));
}
const projectCopyNamespace = "cloudroom.project-copy";
/** `planning`, only here and never shown: the copy's plan had not finished when it was saved, so nothing landed yet. */
export type SavedCopyProgress = ProjectCopyProgress & { planning?: true };
export function projectCopyProgress(db: DbQueryConnection, threadId: string): SavedCopyProgress | null {
  const row = db.select({ value: threadPluginMetadata.metadataJson }).from(threadPluginMetadata)
    .where(and(eq(threadPluginMetadata.threadId, threadId), eq(threadPluginMetadata.pluginId, projectCopyNamespace))).get();
  return row ? JSON.parse(row.value) as SavedCopyProgress : null;
}
export function saveProjectCopyProgress(db: DbQueryConnection, threadId: string, value: SavedCopyProgress): void {
  db.insert(threadPluginMetadata).values({ threadId, pluginId: projectCopyNamespace, metadataJson: JSON.stringify(value) })
    .onConflictDoUpdate({ target: [threadPluginMetadata.threadId, threadPluginMetadata.pluginId], set: { metadataJson: JSON.stringify(value) } }).run();
}

/** A Local parent already heard its Cloud child hasn't started after 10 minutes. Saved once the notice is queued, so an
 *  app restart doesn't tell it again; it holds only for the same start attempt and parent. A start that goes through, a
 *  retry, an archive or a removal clears it (#3574, ADR 20261128-121637). */
const slowStartNamespace = "cloudroom.slow-start-told";
type SlowStart = { startRequestId: string | null; parentThreadId: string };
export function slowStartTold(db: DbQueryConnection, threadId: string, attempt: SlowStart): boolean {
  const row = db.select({ value: threadPluginMetadata.metadataJson }).from(threadPluginMetadata)
    .where(and(eq(threadPluginMetadata.threadId, threadId), eq(threadPluginMetadata.pluginId, slowStartNamespace))).get();
  let saved: Partial<SlowStart> | null = null;
  try { saved = row ? JSON.parse(row.value) as Partial<SlowStart> : null; } catch { return false; } // unreadable: tell, as before
  return saved?.startRequestId === attempt.startRequestId && saved.parentThreadId === attempt.parentThreadId;
}
export function saveSlowStartTold(db: DbQueryConnection, threadId: string, attempt: SlowStart | null): void {
  if (!attempt) { db.delete(threadPluginMetadata).where(and(eq(threadPluginMetadata.threadId, threadId), eq(threadPluginMetadata.pluginId, slowStartNamespace))).run(); return; }
  const metadataJson = JSON.stringify(attempt);
  db.insert(threadPluginMetadata).values({ threadId, pluginId: slowStartNamespace, metadataJson })
    .onConflictDoUpdate({ target: [threadPluginMetadata.threadId, threadPluginMetadata.pluginId], set: { metadataJson } }).run();
}

const TRANSFER_PROGRESS_BATCH_SIZE = 900;

export function listThreadTransferProgress(db: DbQueryConnection, threadIds: readonly string[]) {
  const result = new Map<string, { teleport?: TeleportProgress; projectCopy?: ProjectCopyProgress }>();
  for (let offset = 0; offset < threadIds.length; offset += TRANSFER_PROGRESS_BATCH_SIZE) {
    const rows = db.select({ threadId: threadPluginMetadata.threadId, pluginId: threadPluginMetadata.pluginId, value: threadPluginMetadata.metadataJson })
      .from(threadPluginMetadata)
      .where(and(
        inArray(threadPluginMetadata.threadId, threadIds.slice(offset, offset + TRANSFER_PROGRESS_BATCH_SIZE)),
        inArray(threadPluginMetadata.pluginId, [teleportNamespace, projectCopyNamespace]),
      )).all();
    for (const row of rows) {
      const value = JSON.parse(row.value);
      if (!value) continue;
      const progress = result.get(row.threadId) ?? {};
      if (row.pluginId === teleportNamespace) progress.teleport = value as TeleportProgress;
      else progress.projectCopy = value as ProjectCopyProgress;
      result.set(row.threadId, progress);
    }
  }
  return result;
}

/** The model and effort each of these Cloud threads runs with. */
export function cloudExecutions(db: DbQueryConnection, threadIds: readonly string[]): Map<string, { model: string; reasoningLevel: string }> {
  const result = new Map<string, { model: string; reasoningLevel: string }>();
  // Match CloudQueue.currentReasoning without loading each thread's prompt history.
  const latestEffort = db.select({ effort: sql`json_extract(${cloudroomCommands.input}, '$.reasoning')` }).from(cloudroomCommands)
    .where(and(
      eq(cloudroomCommands.threadId, cloudroomThreads.threadId),
      eq(cloudroomCommands.command, "prompt"),
      sql`case when json_valid(${cloudroomCommands.input}) then json_extract(${cloudroomCommands.input}, '$.teleport_handoff') is not true end`,
    ))
    .orderBy(desc(cloudroomCommands.createdAt), desc(cloudroomCommands.id)).limit(1);
  for (let offset = 0; offset < threadIds.length; offset += TRANSFER_PROGRESS_BATCH_SIZE) {
    const rows = db.select({
      threadId: cloudroomThreads.threadId, model: cloudroomThreads.model, reasoning: cloudroomThreads.reasoning, effort: sql`${latestEffort}`,
    }).from(cloudroomThreads)
      .where(inArray(cloudroomThreads.threadId, threadIds.slice(offset, offset + TRANSFER_PROGRESS_BATCH_SIZE))).all();
    for (const { threadId, model, reasoning, effort } of rows) {
      const reasoningLevel = typeof effort === "string" && reasoningLevelSchema.safeParse(effort).success ? effort : reasoning;
      result.set(threadId, { model, reasoningLevel });
    }
  }
  return result;
}
// The saved Git status can be large, and bindings are read every 1.5 s, so only lastGitStatus() reads it.
const { lastGitStatus: _lastGitStatus, ...bindingColumns } = getTableColumns(cloudroomThreads);
export type Binding = Omit<typeof cloudroomThreads.$inferSelect, "lastGitStatus">;
export type Command = typeof cloudroomCommands.$inferSelect;

export function binding(db: DbQueryConnection, threadId: string): Binding | null {
  return db.select(bindingColumns).from(cloudroomThreads).where(eq(cloudroomThreads.threadId, threadId)).get() ?? null;
}

/** The thread each Cloud session belongs to here, read in one query. */
export function sessionThreads(
  db: DbQueryConnection,
  sessionIds: string[],
): Map<string, string> {
  if (!sessionIds.length) return new Map();
  const rows = db
    .select({
      threadId: cloudroomThreads.threadId,
      sessionId: cloudroomThreads.sessionId,
    })
    .from(cloudroomThreads)
    .where(inArray(cloudroomThreads.sessionId, sessionIds))
    .all();
  return new Map(
    rows.flatMap((row) =>
      row.sessionId ? [[row.sessionId, row.threadId] as const] : [],
    ),
  );
}

export function bindings(db: DbQueryConnection): Binding[] {
  return db.select(bindingColumns).from(cloudroomThreads).all();
}

/** The threads whose start, project copy or queue an earlier run may have left unfinished: the only ones a start
 *  repairs. Checking every thread instead kept the server's port closed for 5 s on a Mac with 17,000 of them. */
export function unfinishedBindings(db: DbQueryConnection): Binding[] {
  const unsettledPrompt = db.select({ id: cloudroomCommands.id }).from(cloudroomCommands)
    .where(and(eq(cloudroomCommands.threadId, cloudroomThreads.threadId), eq(cloudroomCommands.command, "prompt"), inArray(cloudroomCommands.state, ["sending", "accepted", "failed"])));
  const cutCopy = db.select({ id: threadPluginMetadata.threadId }).from(threadPluginMetadata)
    .where(and(eq(threadPluginMetadata.threadId, cloudroomThreads.threadId), eq(threadPluginMetadata.pluginId, projectCopyNamespace), sql`json_extract(${threadPluginMetadata.metadataJson}, '$.phase') in ('cloning', 'uploading')`));
  return db.select(bindingColumns).from(cloudroomThreads).where(or(
    and(isNull(cloudroomThreads.sessionId), like(cloudroomThreads.error, "Cloudroom rejected the request (HTTP 409)%")),
    exists(unsettledPrompt),
    exists(cutCopy),
  )).all();
}

export type OpenBinding = ReturnType<typeof openBindings>[number];
// A waiting model or effort pick isn't work: it goes out once its sandbox is awake.
const hasWork = sql<number>`exists (select 1 from ${cloudroomCommands} where ${cloudroomCommands.threadId} = ${cloudroomThreads.threadId} and ${cloudroomCommands.state} = 'sending' and ${cloudroomCommands.command} <> 'model')`;

export function openBindings(db: DbQueryConnection) {
  return db.select({
    threadId: cloudroomThreads.threadId, sessionId: cloudroomThreads.sessionId, coreUrl: cloudroomThreads.coreUrl,
    status: threads.status, parentThreadId: threads.parentThreadId,
    sending: hasWork, cursor: cloudroomThreads.cursor, accountId: cloudroomThreads.accountId,
  }).from(cloudroomThreads).innerJoin(threads, eq(threads.id, cloudroomThreads.threadId))
    .where(and(isNull(threads.archivedAt), isNull(threads.deletedAt))).all();
}

export function recentSandboxProject(db: DbQueryConnection, sinceMs: number): string | undefined {
  return db
    .select({ projectId: threads.projectId })
    .from(cloudroomThreads)
    .innerJoin(threads, eq(threads.id, cloudroomThreads.threadId))
    .where(and(
      like(cloudroomThreads.coreUrl, `${SANDBOX_PREFIX}%`),
      isNull(threads.archivedAt),
      isNull(threads.deletedAt),
      gt(threads.createdAt, sinceMs),
    ))
    .orderBy(desc(threads.createdAt))
    .limit(1)
    .get()?.projectId;
}

export function openBinding(db: DbQueryConnection, threadId: string): OpenBinding | null {
  return db.select({
    threadId: cloudroomThreads.threadId, sessionId: cloudroomThreads.sessionId, coreUrl: cloudroomThreads.coreUrl,
    status: threads.status, parentThreadId: threads.parentThreadId,
    sending: hasWork, cursor: cloudroomThreads.cursor, accountId: cloudroomThreads.accountId,
  }).from(cloudroomThreads).innerJoin(threads, eq(threads.id, cloudroomThreads.threadId))
    .where(and(eq(cloudroomThreads.threadId, threadId), isNull(threads.archivedAt), isNull(threads.deletedAt))).get() ?? null;
}

export function lastGitStatus(db: DbQueryConnection, threadId: string): string | null {
  return db.select({ value: cloudroomThreads.lastGitStatus }).from(cloudroomThreads).where(eq(cloudroomThreads.threadId, threadId)).get()?.value ?? null;
}

/** Whether an unarchived thread still runs at this Core address. Hidden side chats in their source's sandbox never keep
 *  it; a thread the user hid from the sidebar, or a hidden fork in its own sandbox, still does (#2210). */
export function coreInUse(db: DbQueryConnection, coreUrl: string): boolean {
  const counts = or(eq(threads.visibility, "visible"), isNull(threads.sourceThreadId), sql`${cloudroomThreads.coreUrl} = ${SANDBOX_PREFIX} || ${threads.id}`);
  return Boolean(db.select({ id: threads.id }).from(cloudroomThreads).innerJoin(threads, eq(threads.id, cloudroomThreads.threadId))
    .where(and(eq(cloudroomThreads.coreUrl, coreUrl), counts, isNull(threads.archivedAt), isNull(threads.deletedAt))).get());
}

/** Whether an unstarted Cloud fork still needs this sandbox to copy its source conversation and code. */
export function hasPendingForkFrom(db: DbQueryConnection, sandboxId: string, excludeThreadId?: string): boolean {
  const coreUrl = SANDBOX_PREFIX + sandboxId;
  return Boolean(db.select({ id: threads.id }).from(threads)
    .innerJoin(cloudroomThreads, eq(cloudroomThreads.threadId, threads.id))
    .innerJoin(cloudroomCommands, eq(cloudroomCommands.id, sql`'first_' || ${threads.id}`))
    .where(and(
      excludeThreadId ? ne(threads.id, excludeThreadId) : undefined,
      eq(threads.originKind, "fork"),
      isNull(threads.archivedAt),
      isNull(threads.deletedAt),
      isNull(cloudroomThreads.sessionId),
      eq(cloudroomCommands.state, "sending"),
      sql`exists (select 1 from ${cloudroomThreads} src where src.thread_id = ${threads.sourceThreadId} and src.core_url = ${coreUrl})`,
    )).get());
}

/** Unstamped cloud threads belong to the signed-in account. Before another account signs in, they are stamped with the old one. */
export function stampBindings(db: DbQueryConnection, accountId: string): void {
  db.update(cloudroomThreads).set({ accountId }).where(isNull(cloudroomThreads.accountId)).run();
}

export function saveBinding(db: DbQueryConnection, threadId: string, values: Partial<Omit<typeof cloudroomThreads.$inferSelect, "threadId">>): void {
  db.update(cloudroomThreads).set(values).where(eq(cloudroomThreads.threadId, threadId)).run();
}

export function commands(db: DbQueryConnection, threadId: string, state?: Command["state"]): Command[] {
  return db.select().from(cloudroomCommands).where(and(eq(cloudroomCommands.threadId, threadId), state === undefined ? undefined : eq(cloudroomCommands.state, state))).orderBy(cloudroomCommands.createdAt, cloudroomCommands.id).all();
}

const ended = (state: string) =>
  ["completed", "cancelled", "interrupted"].includes(state);

/** These threads' work: messages, restores, clears and the like. Picks and stops aren't. One indexed read. */
function work(db: DbQueryConnection, threadIds: string[]) {
  return db
    .select({
      threadId: cloudroomCommands.threadId,
      id: cloudroomCommands.id,
      command: cloudroomCommands.command,
      state: cloudroomCommands.state,
    })
    .from(cloudroomCommands)
    .where(inArray(cloudroomCommands.threadId, threadIds))
    .all()
    .filter((row) =>
      /^(prompt|steer|edit|rewind|resume|compact|clear|goal|unarchive_session)$/.test(
        row.command,
      ),
    );
}

/** Of these threads, the ones an app used or with work still to show (#4560): work or a restore saved by an app's ID
 *  (`app_` or a UUID, Core's `user_request`), or work of any origin that is still on its way or ended other than
 *  completed, cancelled or stopped (failed, unknown, …). `dated` (`endedWork`) came before Core's archive, so it doesn't
 *  count. One indexed read. */
export function used(
  db: DbQueryConnection,
  threadIds: string[],
  dated = new Set<string>(),
): string[] {
  return work(db, threadIds)
    .filter(
      (row) =>
        !(dated.has(row.id) && ended(row.state)) &&
        (/^(app_|[0-9a-f-]{8}-[0-9a-f-]{27}$)/i.test(row.id) ||
          !ended(row.state)),
    )
    .map((row) => row.threadId);
}

/** These threads' ended work, as `[id, thread]` (#4560). Ended before Core's list is asked for, it's in that list, which
 *  drops `archived_since` for the user's work after the archive. One indexed read. */
export function endedWork(
  db: DbQueryConnection,
  threadIds: string[],
): [string, string][] {
  return work(db, threadIds)
    .filter((row) => ended(row.state))
    .map((row) => [row.id, row.threadId]);
}

/** The open threads under these, one per entry: children, and side chats shown with them (#4560). One read. */
export function openUnder(db: DbQueryConnection, ids: string[]): string[] {
  return db
    .select({ parent: threads.parentThreadId, source: threads.sourceThreadId })
    .from(threads)
    .where(
      and(
        isNull(threads.archivedAt),
        isNull(threads.deletedAt),
        or(
          inArray(threads.parentThreadId, ids),
          and(
            inArray(threads.sourceThreadId, ids),
            eq(threads.visibility, "hidden"),
            isNull(threads.parentThreadId),
          ),
        ),
      ),
    )
    .all()
    .map((row) => row.parent ?? row.source!);
}

/** Only load command history for threads that could have a queued prompt. */
export function cloudQueueThreads(db: DbQueryConnection, threadId?: string) {
  const pending = db.select({ id: cloudroomCommands.id }).from(cloudroomCommands)
    .where(and(eq(cloudroomCommands.threadId, threads.id), eq(cloudroomCommands.command, "prompt"), inArray(cloudroomCommands.state, ["sending", "accepted"])));
  return db.select({ id: threads.id, providerId: threads.providerId }).from(threads)
    .innerJoin(projects, eq(projects.id, threads.projectId))
    .where(and(
      threadId === undefined ? undefined : eq(threads.id, threadId),
      eq(threads.executionTarget, "cloud"), isNull(threads.deletedAt), isNull(projects.deletedAt),
      exists(pending),
    )).all();
}

export function queuedPrompts(db: DbQueryConnection, threadId: string, all = commands(db, threadId)): Command[] {
  const status = db.select({ status: threads.status }).from(threads).where(eq(threads.id, threadId)).get()?.status;
  const active = status === "active" || status === "pending" || status === "starting";
  const turnId = binding(db, threadId)?.turnId;
  const cancelling = new Set(all.filter(item => item.command === "cancel" && ["sending", "accepted", "completed"].includes(item.state)).map(item => JSON.parse(item.input).target_request_id));
  const queued = all.filter(item => item.command === "prompt" && item.id !== `first_${threadId}` && item.id !== turnId && (item.state === "accepted" || (item.state === "sending" && (active || JSON.parse(item.input).hard_queue))) && !cancelling.has(item.id) && !JSON.parse(item.input).teleport_handoff && !isRetryOfFirst(item.input));
  // Mirror the core: the latest reorder puts its listed prompts first; newer prompts follow in send order.
  const reorder = [...all].reverse().find(item => item.command === "reorder" && ["sending", "accepted", "completed"].includes(item.state));
  if (!reorder) return queued;
  const order: string[] = JSON.parse(reorder.input).order;
  const rank = (id: string) => { const index = order.indexOf(id); return index === -1 ? order.length : index; };
  return queued.map((item, index) => ({ item, index })).sort((a, b) => rank(a.item.id) - rank(b.item.id) || a.index - b.index).map(({ item }) => item);
}

/** Messages whose delete has not reached Core yet. Delivery never sends them meanwhile. */
export function unsentDeletes(db: DbQueryConnection, threadId: string): Set<string> {
  return new Set(commands(db, threadId).filter(item => item.command === "cancel" && item.state === "sending").map(item => JSON.parse(item.input).target_request_id));
}

/** The branch a new cloud thread starts from, saved on its first prompt. Validated by the create request schema. */
export function baseBranch(input: string | undefined): string | undefined {
  const branch: unknown = input ? JSON.parse(input).base_branch : undefined;
  return typeof branch === "string" && /^(?!-)[\w./-]{1,255}$/.test(branch) ? branch : undefined;
}

export function command(db: DbQueryConnection, id: string): Command | null {
  return db.select().from(cloudroomCommands).where(eq(cloudroomCommands.id, id)).get() ?? null;
}

/** A thread the user made in the app (not an agent's child or fork): its first message, `first_<id>`, is the user's
 *  own, so Core may show it the full-access card on turn 1 (#5005). Saved with that message. */
export const personal = (request: { origin?: string }): { person?: true } => request.origin === "app" ? { person: true } : {};

export function isRetryOfFirst(input: string): boolean {
  try { return JSON.parse(input).retry_of_first === true; } catch { return false; }
}

/** The active initial prompt command: `first_<id>` or its latest retry after a failed Core launch. */
export function initialPromptCommand(db: DbQueryConnection, threadId: string, preloaded?: Command[]): Command | null {
  const all = preloaded ?? commands(db, threadId);
  let found: Command | null = null;
  for (const item of all) {
    if (item.id === `first_${threadId}` || (item.command === "prompt" && isRetryOfFirst(item.input))) found = item;
  }
  return found;
}

/** Whether a Cloud start failed before any agent ever ran — either before Core returned a session ID, or inside
 *  Core's async launch before `native_identity` was recorded (excluding native forks, which start via rewind). */
export function isFailedStart(db: DbQueryConnection, threadId: string, saved = binding(db, threadId), preloaded?: Command[]): boolean {
  if (!saved) return false;
  const all = preloaded ?? commands(db, threadId);
  const first = all.find((item) => item.id === `first_${threadId}`);
  if (!saved.sessionId) return first?.state === "failed";
  if (saved.nativeId) return false;
  const latest = initialPromptCommand(db, threadId, all);
  if (!latest || latest.command !== "prompt" || latest.state !== "failed") return false;
  // A /clear, harness switch, move or reset also drops the native ID: only a thread still in error whose agent never
  // started a turn failed to start.
  if (db.select({ status: threads.status }).from(threads).where(eq(threads.id, threadId)).get()?.status !== "error") return false;
  if (db.select({ sequence: events.sequence }).from(events).where(and(eq(events.threadId, threadId), eq(events.type, "turn/started"))).limit(1).get()) return false;
  try { return !JSON.parse(first?.input ?? "{}").fork; } catch { return true; }
}

/** The message or /compact the thread shows as running, while its agent hasn't started it. */
export function unstartedTurn(db: DbQueryConnection, threadId: string): Command | null {
  const turn = command(db, binding(db, threadId)?.turnId ?? initialPromptCommand(db, threadId)?.id ?? `first_${threadId}`);
  return (turn?.command === "prompt" || turn?.command === "compact") && (turn.state === "sending" || turn.state === "accepted") ? turn : null;
}

/** `refusal`: why Cloud refused a failed prompt, and at which step, for its `turn_failed` event. */
export function saveCommandState(db: DbQueryConnection, threadId: string, id: string, state: string, refusal?: Omit<CloudFailure, "category">): boolean {
  const unstarted = unstartedTurn(db, threadId);
  db.update(cloudroomCommands).set({ state }).where(and(eq(cloudroomCommands.id, id), eq(cloudroomCommands.threadId, threadId))).run();
  if (unstarted?.id === id && !["sending", "accepted", "running", "delivered"].includes(state)) {
    // A compaction that never ran changed nothing. As news, it would make the Director's auto-compact try again and again.
    if (unstarted.command === "compact") { saveStatus(db, threadId, "idle", undefined, undefined, true); return false; }
    const next = ["failed", "unknown", "unknown_after_restart"].includes(state) ? "error" : "idle";
    return saveStatus(db, threadId, next, { category: `prompt-${state.replaceAll("_", "-")}`, ...refusal }) && next === "error";
  }
  return false;
}

export function effectivePrompt(db: DbQueryConnection, threadId: string, id: string, pending = false, preloaded?: Command[]): Record<string, unknown> {
  const all = preloaded ?? commands(db, threadId);
  const original = preloaded ? (all.find((item) => item.id === id) ?? null) : command(db, id);
  let input: Record<string, unknown> = original ? JSON.parse(original.input) : {};
  let revision = 1;
  const edits = all
    .filter((item) => item.command === "edit" && (["accepted", "completed"].includes(item.state) || (pending && item.state === "sending")))
    .map((item) => JSON.parse(item.input))
    .filter((item) => item.target_request_id === id)
    .sort((a, b) => a.expected_revision - b.expected_revision);
  for (const edit of edits) {
    if (edit.expected_revision !== revision) continue;
    const { target_request_id: _target, expected_revision: _revision, ...changes } = edit;
    input = { ...input, ...changes };
    revision++;
  }
  return { ...input, revision };
}

/** Threads whose earlier sessions' history is being shown (#237, `projectEarlier`): their old turns tell no plugin. */
export const showingEarlier = new Set<string>();

/** Core's reason when a restart can't reopen a session's saved conversation (core/src/session/mod.rs, `Manager::open`). */
const CORE_HISTORY_LOST = "saved conversation could not be reopened";

/** A status change is new activity only as on Local: a turn ended, or anything failed (a start that never ran needs the user too).
 *  A wake (starting, then idle) or a stop moves nothing in the sidebar and shows no unread dot. `at`: Core's time for the
 *  change, which may be long before the app saw it (the Mac slept). `quiet`: never new activity. */
export function saveStatus(db: DbQueryConnection, threadId: string, status: typeof threads.$inferSelect["status"], cloud?: CloudFailure, at?: number, quiet = false): boolean {
  const before = db.select({ status: threads.status }).from(threads).where(eq(threads.id, threadId)).get();
  if (!before || before.status === status) return false;
  // A Core restart that finds an idle thread's saved conversation gone (#3399): the error shows once it's opened, but it's no news.
  // Only when every prompt completed or was cancelled (a restart never cancels): one that waits, failed or was cut off fails with it, so that is news.
  const lostIdle = before.status === "idle" && cloud?.message?.includes(CORE_HISTORY_LOST) === true
    && commands(db, threadId).every((item) => item.command !== "prompt" || item.state === "completed" || item.state === "cancelled");
  const now = Date.now(), attention = !quiet && ((status === "error" && !lostIdle) || statusTransitionNeedsAttention({ currentStatus: before.status, newStatus: status }));
  const thread = db.update(threads).set({ status, updatedAt: now, ...(attention ? { latestAttentionAt: now } : {}) })
    .where(and(eq(threads.id, threadId), eq(threads.status, before.status))).returning().get();
  if (!thread || showingEarlier.has(thread.id)) return false;
  emitPluginThreadStatusEntered(thread);
  notePlanLimitStatus(thread.id, thread.status, at);
  if (thread.status !== "error" || cloudTurnsElsewhere.has(thread.id)) return true;
  // Noted now, by Core's reason and clock: a catch-up after the Mac slept replays the limit and its resume together.
  if (cloud?.message?.includes(CORE_PLAN_LIMIT)) notePlanLimit(thread.id, { provider: thread.providerId, execution: "cloud_sandbox", child: thread.parentThreadId !== null }, at);
  else notePlanLimitEnded(thread.id);
  noteTurnFailed(thread.id, cloud);
  return true;
}
