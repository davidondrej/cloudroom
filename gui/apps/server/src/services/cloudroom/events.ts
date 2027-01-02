import { createHash } from "node:crypto";
import { fableCreditsTitle } from "@cloudroom/thread-view";
import { commandGuardBlockReason } from "@cloudroom/plugin-sdk/internal/command-guard";
import { getThreadPluginMetadata, patchThreadPluginMetadata, cloudroomCommands, cloudroomThreads, deleteThreadEventSuffixInTransaction, deleteThreadSearchSegment, deriveStoredEventItemFields, events, getLatestBackgroundTaskEventRow, isLiveStreamEventType, listOpenBackgroundTaskItemRowsForThread, refreshThreadEventCacheInTransaction, runAfterTransactionCommit, threads, threadConversationOutlines, getThread, getThreadSpeed, setThreadExecutionOverride, type DbConnection, type DbQueryConnection, type DbTransaction, type AppendStoredThreadEventArgs, type LiveStreamBuffer } from "@cloudroom/db";
import { and, desc, eq, gt } from "drizzle-orm";
import { appendThreadEventsInTransaction, appendThreadProvisioningEventInTransaction, materializeBufferedLiveDeltasInTransaction } from "../threads/thread-events.js";
import { markCustomInstructionsLost } from "../threads/custom-instructions.js";
import { cloudTurnFailure, noteCloudReceiptError } from "../system/auth-failure-telemetry.js";
import { CORE_PLAN_LIMIT, LIMIT_RESUME } from "../system/plan-limit-telemetry.js";
import { announceCloudTurnFailed, cloudTurnsElsewhere, emitPluginProviderRateLimits, emitPluginTurnFailed } from "../plugins/plugin-thread-events.js";
import { CHILD_NOTICE, DSH, LEGACY_CODEX_GOAL_EXTENSION_KIND, CLOUD_AGENT_GONE_STATES, THREAD_ACCOUNT_SWITCH_OPERATION, THREAD_CONTEXT_CLEAR_OPERATION, cloudBackgroundCommandEnd, cloudBackgroundCommandEvent, cloudClaudeRateLimitsEvent, cloudDeltaEvent, cloudItemEvent, codexItemEvent, isStoredFile, isStreamDeltaEvent, joinStreamDeltas, reasoningLevelSchema, serviceTierSchema, threadEventSchema, threadScope, turnScope, encodeClientTurnRequestIdNumber, isCloudroomNote, type ProviderRateLimitState, type ProvisioningTranscriptEntry, type SystemThreadProvisioningStatus, type ThreadEvent, type ThreadEventTurnStatus, type CloudBackgroundCommand } from "@cloudroom/domain";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import { cloudAccountSwitch } from "./account-switches.js";
import { CloudroomError, type SessionRecord } from "./client.js";
import { byGuest } from "./cloud-threads.js";
import { noteSlowRun } from "./slow-jobs.js";
import { codexErrorFields, codexErrorFrameFields, mentionsOpenAISide401 } from "./codex-errors.js";
import { binding, command, commands, coreFailure, isRetryOfFirst, queuedPrompts, saveBinding, saveCommandState, saveStatus, showingEarlier, effectivePrompt, statusOf, unstartedTurn, type Binding, type Command } from "./store.js";

const object = z.record(z.string(), z.unknown());
const nativeFrame = z.object({ method: z.string(), params: object.optional() });
// GUI provider ID → cloud core harness ID.
export const CLOUD_HARNESSES = { codex: "codex", pi: "pi", uncensored: "pi", "cloudroom-agent": "pi", "claude-code": "claude-code", "acp-cursor": "cursor", "acp-fx": "fx", "acp-opencode": "opencode", "acp-hermes-agent": "hermes", "acp-devin": "devin", "acp-droid": "droid", "acp-kimi": "kimi", "acp-antigravity": "antigravity", "acp-openclaw": "openclaw", "acp-agent-zero": "agent-zero", "acp-omp": "omp", "acp-grok": "grok", [DSH.providerId]: DSH.harness, "acp-a0lite": "a0lite" } as const;
export type CloudProvider = keyof typeof CLOUD_HARNESSES;
export const isCloudProvider = (id: string | undefined): id is CloudProvider => id !== undefined && Object.hasOwn(CLOUD_HARNESSES, id);
export const HARNESS_NAMES: Record<CloudProvider, string> = { codex: "Codex", pi: "Pi", uncensored: "Uncensored", "cloudroom-agent": "Cloudroom", "claude-code": "Claude Code", "acp-cursor": "Cursor", "acp-fx": "fx", "acp-opencode": "opencode", "acp-hermes-agent": "Hermes Agent", "acp-devin": "Devin", "acp-droid": "Droid", "acp-kimi": "Kimi Code", "acp-antigravity": "Antigravity", "acp-openclaw": "OpenClaw", "acp-agent-zero": "Agent Zero", "acp-omp": "omp", "acp-grok": "Grok Build", [DSH.providerId]: DSH.name, "acp-a0lite": "A0 Lite" };
/** Uncensored and Cloudroom run on Core's Pi with their own providers, so Pi's rules cover all three. */
export const isPi = (id: string | null | undefined): id is "pi" | "uncensored" | "cloudroom-agent" => id === "pi" || id === "uncensored" || id === "cloudroom-agent";
/** The app's agent for one of Core's harnesses. */
export const appProvider = (harness: unknown, model?: string | null): CloudProvider | undefined =>
  harness === "pi" && model?.startsWith("uncensored/") ? "uncensored"
  : harness === "pi" && model?.startsWith("cloudroom/") ? "cloudroom-agent"
  : (Object.keys(CLOUD_HARNESSES) as CloudProvider[]).find((id) => CLOUD_HARNESSES[id] === harness);
/** Accept a GUI provider ID or Core's harness ID. Pi models can identify Uncensored. */
export const normalizeCloudProvider = (
  id: string,
  model?: string | null,
): CloudProvider | undefined =>
  id === "pi" && model?.startsWith("uncensored/") ? "uncensored"
  : isCloudProvider(id) ? id
  : appProvider(id, model);
export function unsupportedCloudProvider(providerId: string): ApiError {
  const valid = Object.keys(CLOUD_HARNESSES).join(", ");
  return new ApiError(
    400,
    "cloudroom_unsupported",
    `Cloud provider ${JSON.stringify(providerId)} is unsupported. Valid Cloud provider IDs are ${valid}.`,
  );
}
export const isAcpProvider = (id: string | undefined): id is Extract<CloudProvider, `acp-${string}`> => isCloudProvider(id) && id.startsWith("acp-");
const FINISHED = ["completed", "failed", "interrupted", "unknown", "unknown_after_restart"];
/** A message that failed or was cancelled may never have reached the agent. If it carried the custom instructions, the next one must. */
function lostInstructions(tx: DbTransaction, threadId: string, message: Command | null): void {
  if (message && (JSON.parse(message.input) as { customInstructions?: string }).customInstructions) markCustomInstructionsLost(tx, threadId);
}
const turnStatus = (state: string): ThreadEventTurnStatus => state === "completed" ? "completed" : state === "interrupted" ? "interrupted" : "failed";
export function endedTurn(record: SessionRecord): ThreadEventTurnStatus | null {
  const receipt = record.kind === "receipt" ? z.object({ command: z.string(), state: z.string() }).safeParse(record.data) : null;
  if (!receipt?.success || !["prompt", "auto"].includes(receipt.data.command) || !FINISHED.includes(receipt.data.state)) return null;
  return turnStatus(receipt.data.state);
}
// The last error already says this: same title, or a Codex message moved to the start of its detail.
const sameError = (last: { message?: unknown; detail?: unknown }, message: string) => (typeof last.message === "string" && last.message.endsWith(message)) || (typeof last.detail === "string" && `${last.detail}\n\n`.startsWith(`${message}\n\n`));
// A lost or failed agent: its stderr tail and Core's diagnostic ID (#949), which finds the exit record.
const exitDetail = (data: Record<string, unknown>) => {
  const detail = [typeof data.stderr === "string" && `Harness stderr (last lines):\n${data.stderr.trimEnd()}`, typeof data.diagnostic_id === "string" && `Cloudroom diagnostic ID: ${data.diagnostic_id}`].filter(Boolean).join("\n\n");
  return detail ? { detail } : {};
};
const roomRequestId = (id: string) => encodeClientTurnRequestIdNumber({ value: createHash("sha256").update(id).digest().readUIntBE(0, 6) });

function messageReasoning(input: string, fallback: string): string {
  try {
    const value = JSON.parse(input).reasoning;
    return reasoningLevelSchema.safeParse(value).success ? value : fallback;
  } catch {
    return fallback;
  }
}

function requestedTurns(db: DbQueryConnection, threadId: string) {
  const found = new Map<string, { id: string; sequence: number }>();
  for (const row of db.select({ id: events.id, data: events.data, sequence: events.sequence }).from(events).where(and(eq(events.threadId, threadId), eq(events.type, "client/turn/requested"))).all()) {
    try {
      const requestId = JSON.parse(row.data).requestId;
      if (typeof requestId === "string") found.set(requestId, { id: row.id, sequence: row.sequence });
    } catch { /* a malformed row cannot match a live cloud request */ }
  }
  return found;
}

function turnStarted(db: DbQueryConnection, threadId: string, turnId: string): boolean {
  return Boolean(db.select({ id: events.id }).from(events).where(and(eq(events.threadId, threadId), eq(events.turnId, turnId), eq(events.type, "turn/started"))).get());
}

function lastStartedTurn(db: DbQueryConnection, threadId: string): string | null {
  return db.select({ turnId: events.turnId }).from(events).where(and(eq(events.threadId, threadId), eq(events.type, "turn/started"))).orderBy(desc(events.sequence)).limit(1).get()?.turnId ?? null;
}

// A request Codex took into the turn already running has no turn/started of its own: that running turn owns it (#2022).
function owningTurn(db: DbQueryConnection, threadId: string, turnId: string): string | null {
  return turnStarted(db, threadId, turnId) ? turnId : lastStartedTurn(db, threadId);
}

/** Who sent a prompt that no thread sent: the user, a teammate they let type here, or Cloudroom itself. A teammate's
 *  message shows like the user's, but the mark keeps it from ever counting as the user's own words. */
function noticeSender(db: DbQueryConnection, saved: Binding, request: Command, text: unknown) {
  if (byGuest(request.id)) return { initiator: "user", guest: true };
  if (!isCloudroomNote(request.id, text)) return { initiator: "user" };
  const match = CHILD_NOTICE.exec(text);
  if (!match) return { initiator: "system" };
  // Core joins the reports of several children into one (docs/scopes/queue.md).
  const count = text.match(new RegExp(CHILD_NOTICE, "gm"))!.length;
  if (count > 1) return { initiator: "system", systemMessageKind: "child-outcome-batch", systemMessageSubject: { kind: "thread-batch", count } };
  const [, title, titledId, untitledId, state] = match;
  const sessionId = (titledId ?? untitledId)!;
  // A child in a sandbox of its own (ADR 0229) is named by its thread ID.
  const child = sessionId.startsWith("thr_") ? { threadId: sessionId } : db.select({ threadId: cloudroomThreads.threadId }).from(cloudroomThreads)
    .where(and(eq(cloudroomThreads.coreUrl, saved.coreUrl), eq(cloudroomThreads.sessionId, sessionId))).get();
  return {
    initiator: "system",
    systemMessageKind: state === "completed:" ? "child-completed" : state === "failed or" ? "child-failed" : "child-interrupted",
    systemMessageSubject: child ? { kind: "thread", threadId: child.threadId, threadName: title ?? (getThread(db, child.threadId)?.title || sessionId) } : null,
  };
}


/** A plan-limit continuation after a Cloud account switch (ADR 0117): the limit row then shows the switch in one line
 *  (ADR 20261107-082837). Core sends its own "keep working" only after a switch, even for a limit hit later on the old
 *  login; the website's resume loop counts only when the switch came after the limit. */
function switchContinuation(db: DbQueryConnection, threadId: string, provider: string | undefined, request: Command) {
  const text = effectivePrompt(db, threadId, request.id).text;
  const core = request.id.startsWith("continue_");
  if (!provider || !(core || (typeof text === "string" && LIMIT_RESUME.test(text)))) return null;
  const switched = cloudAccountSwitch(provider, request.createdAt);
  if (!switched) return null;
  const limit = db.select({ data: events.data, createdAt: events.createdAt }).from(events)
    .where(and(eq(events.threadId, threadId), eq(events.type, "system/error"))).orderBy(desc(events.sequence)).limit(1).get();
  if (!limit || (!core && limit.createdAt > switched.at)) return null;
  if (!limit.data.includes(CORE_PLAN_LIMIT)) {
    const { message } = JSON.parse(limit.data);
    if (provider !== "claude-code" || typeof message !== "string" ||
        !fableCreditsTitle(message)) return null;
  }
  return { provider, from: switched.from, to: switched.to };
}

function promptRequestedEvent(db: DbQueryConnection, saved: Binding, request: Command, steeredTurnId?: string, hidden = false): ThreadEvent {
  const stored = effectivePrompt(db, saved.threadId, request.id);
  const content = Array.isArray(stored.content) ? stored.content : [{ type: "text", text: stored.text ?? "", mentions: [] }];
  // A phone with the Mac off names its photos and files only in `attachments` (Core would read them twice from both):
  // they show from there when the content has none.
  const local = content.some((part: { type?: unknown }) => part?.type === "localImage" || (part?.type === "localFile" && !isStoredFile(part)));
  const attached = local || !Array.isArray(stored.attachments) ? [] : (stored.attachments as { kind?: unknown; path?: unknown }[])
    .filter(item => typeof item?.path === "string" && item.path)
    .map(item => ({ type: item.kind === "image" ? "localImage" : "localFile", path: item.path as string }));
  const input = [...content, ...attached];
  const initial = request.id === `first_${saved.threadId}`;
  const sender = typeof stored.sender_thread_id === "string" ? stored.sender_thread_id : null;
  return threadEventSchema.parse({
    type: "client/turn/requested", scope: threadScope(), threadId: saved.threadId,
    direction: "outbound", requestId: roomRequestId(request.id), source: initial ? "spawn" : "tell", ...(sender ? { initiator: "agent" } : noticeSender(db, saved, request, stored.text)), senderThreadId: sender,
    input: hidden ? input.map((block: Record<string, unknown>) => ({ ...block, visibility: "agent-only" })) : input,
    target: steeredTurnId ? { kind: "steer", expectedTurnId: steeredTurnId } : { kind: initial ? "thread-start" : "new-turn" },
    request: { method: initial ? "thread/start" : "turn/start", params: {} },
    execution: { source: "client/turn/requested", model: saved.model, reasoningLevel: messageReasoning(JSON.stringify(stored), saved.reasoning), permissionMode: "full", serviceTier: serviceTierSchema.catch("default").parse(stored.service_tier ?? getThreadSpeed(db, saved.threadId)) },
  });
}

function appendPrompt(tx: DbTransaction, saved: Binding, request: Command): void {
  const event = promptRequestedEvent(tx, saved, request);
  appendThreadEventsInTransaction(tx, [{
    threadId: saved.threadId, environmentId: null, providerThreadId: saved.nativeId, createdAt: request.createdAt,
    type: event.type, scope: event.scope, data: event,
  } as AppendStoredThreadEventArgs]);
}

export function projectInitialPrompt(tx: DbTransaction, threadId: string): boolean {
  const saved = binding(tx, threadId);
  const request = command(tx, `first_${threadId}`);
  if (!saved || !request || request.command !== "prompt" || saved.turnId ||
      !(request.state === "sending" || request.state === "accepted" || (request.state === "failed" && !saved.sessionId)) ||
      requestedTurns(tx, threadId).has(roomRequestId(request.id))) return false;
  appendPrompt(tx, saved, request);
  return true;
}

export type StartStep = { key: string; text?: string; status: "started" | "completed" | "failed" };
type StartProgress = { provisioningId: string; status: SystemThreadProvisioningStatus; entries: ProvisioningTranscriptEntry[] };

/** A cloud start writes the same event as a local one, so it gets the same "Provisioning thread" block.
 *  `open` begins a new block; other steps join the latest one, and finished steps show how long they took. */
export function appendStartProgress(tx: DbTransaction, threadId: string, steps: StartStep[], block: "active" | "completed" | "failed" = "active", open = false): boolean {
  const rows = tx.select({ data: events.data }).from(events)
    .where(and(eq(events.threadId, threadId), eq(events.type, "system/thread-provisioning"))).orderBy(events.sequence).all()
    .map((row) => JSON.parse(row.data) as StartProgress);
  const latest = open ? undefined : rows.at(-1);
  if (!open && !latest) return false;
  const provisioningId = latest?.provisioningId ?? `cloud-start:${threadId}:${Date.now()}`;
  const known = new Map(rows.filter((row) => row.provisioningId === provisioningId).flatMap((row) => row.entries).map((entry) => [entry.key, entry]));
  const now = Date.now();
  const unfinished: StartStep[] = block === "failed" ? [...known.values()].filter((entry) => entry.status === "started").map(({ key }) => ({ key, status: "failed" })) : [];
  const entries = [...unfinished, ...steps].flatMap(({ key, text, status }): ProvisioningTranscriptEntry[] => {
    const previous = known.get(key);
    const label = text ?? previous?.text;
    if (!label || (previous?.status === status && previous.text === label)) return [];
    const startedAt = previous?.startedAt ?? now;
    return [{ type: "step", key, text: label, status, startedAt, ...(previous && status !== "started" ? { metadata: { durationMs: now - startedAt } } : {}) }];
  });
  const status = latest?.status === "completed" ? "completed" : block;
  if (!entries.length && latest?.status === status) return false;
  appendThreadProvisioningEventInTransaction(tx, { threadId, environmentId: null, provisioningId, status, entries });
  return true;
}

/** Whether a step of the latest start block still runs, like a fork's code that an app restart cut off. */
export function startStepRunning(db: DbQueryConnection, threadId: string, key: string): boolean {
  const rows = db.select({ data: events.data }).from(events)
    .where(and(eq(events.threadId, threadId), eq(events.type, "system/thread-provisioning"))).orderBy(events.sequence).all()
    .map((row) => JSON.parse(row.data) as StartProgress);
  const latest = rows.at(-1)?.provisioningId;
  return rows.filter((row) => row.provisioningId === latest).flatMap((row) => row.entries).filter((entry) => entry.key === key).at(-1)?.status === "started";
}

/** Shows a message or a /compact as running the moment it's sent, so the next message queues behind it. */
export function projectFollowUp(tx: DbTransaction, threadId: string, id: string): boolean {
  const saved = binding(tx, threadId);
  const request = command(tx, id);
  const status = getThread(tx, threadId)?.status;
  const lazySideChat = Boolean(saved && !saved.sessionId && command(tx, `first_${threadId}`)?.command === "side_chat");
  // A failed thread stays failed on a /compact: its next message must still restart the agent.
  const free = request?.command === "prompt" ? status === "idle" || status === "error" : request?.command === "compact" && status === "idle";
  if (!request || !free || !saved || (!saved.sessionId && !lazySideChat) || saved.queuePaused || queuedPrompts(tx, threadId).length) return false;
  saveBinding(tx, threadId, { turnId: id, error: null });
  saveStatus(tx, threadId, lazySideChat ? "starting" : "active");
  if (request.command === "prompt") appendPrompt(tx, saved, request);
  return true;
}

export function retractStillQueuedPrompts(db: DbConnection, threadId: string, requestIds: readonly string[]): boolean {
  const wanted = new Set(requestIds.filter(id => id !== `first_${threadId}`).map(roomRequestId));
  const matches = [...requestedTurns(db, threadId)].filter(([id]) => wanted.has(id));
  if (!matches.length) return false;
  db.transaction((tx) => {
    for (const [, row] of matches) {
      tx.delete(events).where(eq(events.id, row.id)).run();
      deleteThreadSearchSegment(tx, threadId, `event:${row.sequence}`);
    }
    tx.delete(threadConversationOutlines).where(eq(threadConversationOutlines.threadId, threadId)).run();
    refreshThreadEventCacheInTransaction(tx, threadId);
  });
  return true;
}

/** A streamed token: Core sends one record per piece of a reply, reasoning, or command output, and it only adds events. */
export function isStreamDelta(record: SessionRecord): boolean {
  if (["text_delta", "thinking_delta", "tool_delta"].includes(record.kind))
    return true;
  const method =
    record.kind === "native_event"
      ? (record.data as { method?: unknown } | null)?.method
      : undefined;
  return typeof method === "string" && /(?:\/delta|Delta)$/.test(method);
}

// Records that can wait are saved together this often (#1248). Every save costs about the same disk write however
// little it holds, and the app shows streamed text a whole line at a time. The daemon's sink does the same for
// Local threads (STREAM_DELTA_DEBOUNCE_MS).
export const STREAM_BATCH_MS = 250;
export const STREAM_BATCH_MAX_RECORDS = 500;
// Records that only add events: the stream loop has no other work before or after them.
const PLAIN_RECORD_KINDS = ["item_started", "item_completed", "native_event"];
// Plain records nobody waits to see: a line of the harness's own chat file (no event, only the cursor), token
// counts, and tool progress.
const QUIET_RECORD_KINDS = ["native_record", "usage", "tool_snapshot"];

/**
 * How the stream loop saves a record. Every save is a disk write of about the same size, however little it holds
 * (#1248), so records share one where they can.
 * - "wait": saved with the next batch, at most STREAM_BATCH_MS later.
 * - "now": saved at once, in one transaction with the records that waited.
 * - "alone": the loop has other work to do around it. The waiting records are saved first.
 */
export function recordSaving(record: SessionRecord): "wait" | "now" | "alone" {
  if (isStreamDelta(record) || QUIET_RECORD_KINDS.includes(record.kind)) return "wait";
  return PLAIN_RECORD_KINDS.includes(record.kind) && !mentionsOpenAISide401(record) ? "now" : "alone";
}

/** Where showing an earlier session's history left off, carried from one page to the next. */
export type EarlierSession = { session: string; after: number; nativeId: string | null; turnId: string | null; harness: string | null };

const historyReadPlugin = "cloudroom.history-read";
export function historyProgress(db: DbConnection, threadId: string): EarlierSession | undefined {
  return getThreadPluginMetadata(db, threadId, historyReadPlugin).metadata.progress as EarlierSession | undefined;
}

export function saveHistoryProgress(db: DbConnection, threadId: string, progress?: EarlierSession) {
  const result = patchThreadPluginMetadata(db, { threadId, pluginId: historyReadPlugin,
    set: progress ? { progress } : {}, remove: progress ? [] : ["progress"] });
  if (!result.ok) throw new Error("Could not save Cloud history progress");
}

/** The app's agent for a session, from its start receipt (Core names its own harness). */
export function sessionHarness(records: readonly SessionRecord[]): string | null {
  const start = records.find((record) => record.kind === "receipt" && (record.data as { command?: unknown }).command === "start")?.data as { input?: { harness?: unknown; provider?: unknown; model?: unknown } } | undefined;
  const model = typeof start?.input?.model === "string"
    ? (typeof start?.input?.provider === "string" && !start.input.model.includes("/") ? `${start.input.provider}/${start.input.model}` : start.input.model)
    : undefined;
  return appProvider(start?.input?.harness, model) ?? null;
}

/** Saved history shown here (#237, App 4): never acted on, and its turns change no status or date and tell no plugin.
 *  For a session before the thread's current one (`earlier`), the thread points at that session inside one
 *  transaction, with its own agent and where its last page left off, then back, so no send or stream sees it. */
export function projectShown(db: DbConnection, threadId: string, records: readonly SessionRecord[], next?: "more" | EarlierSession, earlier?: EarlierSession): { types: ThreadEvent["type"][]; earlier?: EarlierSession } {
  return db.transaction((tx) => {
    const current = binding(tx, threadId), thread = tx.select().from(threads).where(eq(threads.id, threadId)).get();
    if (!current?.sessionId || !thread) return { types: [] };
    if (!records.length) {
      if (next !== "more" && (current.cursor || next)) saveHistoryProgress(db, threadId, next);
      return { types: [] };
    }
    showingEarlier.add(threadId);
    try {
      if (earlier) {
        saveBinding(tx, threadId, { sessionId: earlier.session, cursor: earlier.after, nativeId: earlier.nativeId, turnId: earlier.turnId });
        if (earlier.harness) tx.update(threads).set({ providerId: earlier.harness }).where(eq(threads.id, threadId)).run();
      }
      const types = projectRecords(tx as unknown as DbConnection, threadId, records);
      // Save the next page with its events. A switch may reset the live binding before we retry.
      const reached = binding(tx, threadId)!;
      const progress = { session: reached.sessionId!, after: reached.cursor, nativeId: reached.nativeId, turnId: reached.turnId, harness: earlier ? earlier.harness : thread.providerId };
      saveHistoryProgress(db, threadId, next === "more" ? progress : next);
      if (earlier) {
        const { threadId: _same, ...restore } = current;
        saveBinding(tx, threadId, restore);
      }
      tx.update(threads).set({ status: thread.status, updatedAt: thread.updatedAt, latestAttentionAt: thread.latestAttentionAt, providerId: thread.providerId }).where(eq(threads.id, threadId)).run();
      return { types, earlier: progress };
    } finally { showingEarlier.delete(threadId); }
  });
}

export function projectRecord(db: DbConnection, threadId: string, record: SessionRecord, codexOutage = false, liveStreamBuffer?: LiveStreamBuffer): ThreadEvent["type"][] {
  return projectRecords(db, threadId, [record], codexOutage, liveStreamBuffer);
}

/**
 * Saves records in order, in one transaction. Streamed pieces of one item that follow each other become one
 * event row: a row per token is what made streaming write so much (#1248). When `liveStreamBuffer` is
 * provided, live streaming deltas stay in RAM and never hit SQLite `events` (ADR 20261208-123313).
 */
export function projectRecords(
  db: DbConnection,
  threadId: string,
  records: readonly SessionRecord[],
  codexOutage = false,
  liveStreamBuffer?: LiveStreamBuffer,
): ThreadEvent["type"][] {
  let cloudPlanLimit = false;
  let receiptPlanLimit = false;
  let turnedError = false;
  const latestRateLimits: { current: { rateLimits: ProviderRateLimitState; observedAtMs: number } | null } = { current: null };
  const receiptErrors: Parameters<typeof noteCloudReceiptError>[1][] = [];
  const types = db.transaction((tx) => {
    // The newest streamed piece, not yet written, so the next piece can join it.
    const held: { piece: AppendStoredThreadEventArgs | null } = { piece: null };
    // Live-buffer mutations run only after the SQLite transaction commits, so a rolled-back batch retry never doubles text.
    const pendingLiveOps: (() => void)[] = [];
    const clearedItemsInTx = new Set<string>();
    const inTxLiveDeltas: { itemId: string | null; turnId: string | null; args: AppendStoredThreadEventArgs }[] = [];
    // Where Codex output goes for the newest request, looked up once per request and started turn, not per frame.
    let codexTurn: { request: string; turn: string | null } | null = null;
    const takeHeld = () => {
      const piece = held.piece;
      held.piece = null;
      return piece ? [piece] : [];
    };
    let advanced = false;
    const types = records.flatMap((record) => {
    // Only a streamed piece may follow a held one unwritten: anything else may read or cut the saved events.
    if (!isStreamDelta(record)) appendThreadEventsInTransaction(tx, takeHeld());
    const saved = binding(tx, threadId);
    if (!saved || record.sequence <= saved.cursor) return [];
    if (record.session_id !== saved.sessionId) throw new Error("Cloudroom session mismatch");
    const data = object.parse(record.data ?? {});
    const harness = getThread(tx, threadId)?.providerId;
    const projected: ThreadEvent[] = [];
    const emit = (event: unknown) => {
      const parsed = threadEventSchema.safeParse(event);
      if (!parsed.success) throw new CloudroomError(`Invalid cloud event fields: ${parsed.error.issues.map((issue) => issue.path.join(".") || issue.message).join(", ")}`);
      projected.push(parsed.data);
    };
    // An agent's `room-cli mac switch` shows as a plain row: "Switched to Windows PC" (ADR 20261221-111250).
    if (["storage_warning", "storage_pause", "storage_recovered", "computer_switched"].includes(record.kind)) {
      emit({ type: "system/operation", scope: threadScope(), threadId, operation: record.kind,
        operationId: `cloud-storage:${record.sequence}`, status: "completed", message: z.string().parse(data.text) });
    }
    if (record.kind === "prompt_warning" && saved.nativeId) {
      emit({ type: "provider/warning", scope: threadScope(), threadId, providerThreadId: saved.nativeId, category: "general",
        summary: z.string().parse(data.message), ...(typeof data.detail === "string" ? { details: data.detail } : {}) });
    }
    // Claude's safeguards flagged a message and it switched models: the same notice as a Local thread's (#1313).
    if (record.kind === "model_fallback" && saved.nativeId && typeof data.original_model === "string" && data.original_model && typeof data.fallback_model === "string" && data.fallback_model) {
      emit({ type: "provider/modelFallback", scope: threadScope(), threadId, providerThreadId: saved.nativeId, reason: "refusal",
        originalModel: data.original_model, fallbackModel: data.fallback_model, message: String(data.message ?? "") });
    }
    if (record.kind === "rate_limits" && harness === "claude-code" && saved.nativeId) {
      const mapped = cloudClaudeRateLimitsEvent(data, { threadId, providerThreadId: saved.nativeId, scope: threadScope() });
      if (mapped) {
        emit(mapped.event);
        latestRateLimits.current = { rateLimits: mapped.rateLimits, observedAtMs: record.timestamp_ms ?? Date.now() };
      }
    }
    if (record.kind === "teleport") {
      const imported = z.array(z.object({ request_id: z.string(), input: object, state: z.string() })).parse(data.prompts);
      for (const [index, prompt] of imported.entries()) {
        if (!command(tx, prompt.request_id)) tx.insert(cloudroomCommands).values({ id: prompt.request_id, threadId, command: "prompt", input: JSON.stringify(prompt.input), state: prompt.state, createdAt: (record.timestamp_ms ?? 0) + index }).run();
      }
      if (typeof data.native_id === "string") saveBinding(tx, threadId, { nativeId: data.native_id });
      // A Cloud fork arrives the same way, but it is a new thread, not a moved one.
      if (object.parse(object.parse(data.receipt).input).fork !== true) emit({ type: "system/operation", scope: threadScope(), threadId, operation: "teleport", operationId: `teleport:${record.sequence}`, status: "completed", message: "Conversation continued in cloud; files may still be uploading." });
    }
    if (record.kind === "receipt") {
      const receipt = z.object({ request_id: z.string(), command: z.string(), state: z.string(), error: z.string().optional() }).parse(data);
      const previous = command(tx, receipt.request_id);
      if (!previous && ["prompt", "edit", "cancel", "reorder", "steer"].includes(receipt.command) && data.input) {
        tx.insert(cloudroomCommands).values({ id: receipt.request_id, threadId, command: receipt.command as "prompt" | "edit" | "cancel" | "reorder" | "steer", input: JSON.stringify(data.input), state: receipt.state, createdAt: record.timestamp_ms ?? 0 }).run();
      }
      // A speed picked on another device or by the website. One picked here since then wins.
      const speed = !previous && receipt.command === "model" && !showingEarlier.has(threadId) && serviceTierSchema.safeParse(object.parse(data.input ?? {}).service_tier).data;
      if (speed) {
        tx.insert(cloudroomCommands).values({ id: receipt.request_id, threadId, command: "model", input: JSON.stringify({ service_tier: speed, session: record.session_id }), state: receipt.state, createdAt: record.timestamp_ms ?? 0 }).run();
        if (!commands(tx, threadId, "sending").some((item) => item.command === "model" && JSON.parse(item.input).service_tier)) setThreadExecutionOverride(tx, { threadId, serviceTierOverride: speed });
      }
      // Core runs an accepted /compact at once, or holds it until the agent wakes or its turn ends.
      const accepted = receipt.command === "compact" && receipt.state === "accepted", held = accepted && object.parse(data.input ?? {}).waiting === true;
      if (saveCommandState(tx, threadId, receipt.request_id, accepted && !held ? "running" : receipt.state, { step: "core" })) turnedError = true;
      // Codex reports its own compaction; other harnesses only confirm it with this receipt, so its row follows it from
      // start to end. One held behind a running turn shows once it runs, not in the middle of that turn.
      const compaction = receipt.command === "compact" && harness !== "codex" && saved.nativeId && (!held || saved.turnId === receipt.request_id)
        ? { threadId, providerThreadId: saved.nativeId, scope: turnScope(receipt.request_id) } : null;
      if (["failed", "unknown", "unknown_after_restart"].includes(receipt.state)) lostInstructions(tx, threadId, previous);
      if (receipt.command === "start" && receipt.state === "accepted" && object.parse(data.input).workspace && (getThread(tx, threadId)?.status !== "idle" || unstartedTurn(tx, threadId))) saveStatus(tx, threadId, "pending");
      if ((isPi(harness) || isAcpProvider(harness) || harness === "claude-code") && (receipt.command === "auto" || (previous && receipt.command === "prompt")) && FINISHED.includes(receipt.state) && saved.nativeId && turnStarted(tx, threadId, receipt.request_id)) {
        emit({ threadId, providerThreadId: saved.nativeId, scope: turnScope(receipt.request_id), type: "turn/completed", status: turnStatus(receipt.state) });
      }
      // Only this turn's error counts: the same plan limit on the next turn is a new card, not a repeat.
      const lastError = () => {
        const turn = tx.select({ sequence: events.sequence }).from(events).where(and(eq(events.threadId, threadId), eq(events.type, "turn/started"))).orderBy(desc(events.sequence)).limit(1).get()?.sequence ?? -1;
        return tx.select({ data: events.data }).from(events).where(and(eq(events.threadId, threadId), eq(events.type, "system/error"), gt(events.sequence, turn))).orderBy(desc(events.sequence)).limit(1).get();
      };
      const error = receipt.error ? codexErrorFields(receipt.error, codexOutage) : null;
      if (["failed", "unknown", "unknown_after_restart"].includes(receipt.state) && error?.message.includes(CORE_PLAN_LIMIT)) {
        receiptPlanLimit = true;
      }
      if (["failed", "unknown", "unknown_after_restart"].includes(receipt.state) && error && !projected.some((event) => event.type === "system/error" && event.message === error.message) && !sameError(JSON.parse(lastError()?.data ?? "{}"), error.message)) {
        // The compaction's row already says it failed: only a real reason gets a row of its own.
        if (!compaction || !error.message.startsWith("Context compaction failed")) emit({ type: "system/error", scope: threadScope(), threadId, ...error });
        if (!showingEarlier.has(threadId)) receiptErrors.push({
          requestId: receipt.request_id, command: receipt.command, state: receipt.state, message: error.message,
          turn: cloudTurnFailure(db, threadId, roomRequestId(receipt.request_id), harness),
        });
      }
      if (compaction) {
        const item = { type: "contextCompaction", id: receipt.request_id };
        if (!turnStarted(tx, threadId, receipt.request_id)) {
          emit({ ...compaction, type: "turn/started" });
          emit({ ...compaction, type: "item/started", item });
        }
        if (receipt.state === "completed") {
          emit({ ...compaction, type: "item/completed", item });
          emit({ ...compaction, type: "thread/compacted" });
        }
        if (FINISHED.includes(receipt.state)) emit({ ...compaction, type: "turn/completed", status: turnStatus(receipt.state) });
      }
      if (receipt.state === "accepted" && (receipt.command === "stop" || (receipt.command === "resume" && !(data.input && object.parse(data.input).keep_paused)))) {
        saveBinding(tx, threadId, { queuePaused: receipt.command === "stop" });
        const unstarted = receipt.command === "stop" ? unstartedTurn(tx, threadId) : null;
        if (unstarted) saveStatus(tx, threadId, "idle", undefined, undefined, unstarted.command === "compact");
      }
      if (receipt.command === "cancel" && ["accepted", "completed"].includes(receipt.state)) {
        const stored = data.input ? object.parse(data.input) : previous ? JSON.parse(previous.input) as { target_request_id?: string } : {};
        if (typeof stored.target_request_id === "string") {
          saveCommandState(tx, threadId, stored.target_request_id, "cancelled");
          lostInstructions(tx, threadId, command(tx, stored.target_request_id));
        }
      }
      if (receipt.command === "steer" && receipt.state === "completed" && previous?.command === "steer" && saved.nativeId && !requestedTurns(tx, threadId).has(roomRequestId(previous.id))) {
        const target = z.object({ target_request_id: z.string() }).parse(JSON.parse(previous.input)).target_request_id;
        // Codex may never start the target turn (a child's notice it took into the running turn): history must still restore (#4703).
        // The request names the same turn as the acceptance, or the timeline shows the steer as an editable message.
        const accepted = owningTurn(tx, threadId, target);
        emit(promptRequestedEvent(tx, saved, previous, accepted ?? target));
        if (accepted) emit({ threadId, providerThreadId: saved.nativeId, scope: turnScope(accepted), type: "turn/input/accepted", clientRequestId: roomRequestId(previous.id) });
      }
    }
    if (record.kind === "receipt" && data.command === "rewind" && data.state === "accepted") saveStatus(tx, threadId, "starting");
    // A rewind whose agent died carries the thread's state (#4166): a lost thread stays an error, so the next message resumes it.
    if (record.kind === "rewind_failed") {
      const kept = typeof data.state === "string" ? statusOf(data.state) : null;
      if (kept !== "error") saveStatus(tx, threadId, kept ?? "idle");
    }
    if (record.kind === "native_identity" && typeof data.id === "string") {
      saveBinding(tx, threadId, { nativeId: data.id });
    }
    if (record.kind === "session_reset") {
      saveBinding(tx, threadId, { nativeId: null, turnId: null, error: null });
      markCustomInstructionsLost(tx, threadId);
      emit({
        type: "system/operation",
        scope: threadScope(),
        threadId,
        operation: "session_recovery",
        operationId: `session-reset:${record.sequence}`,
        status: "completed",
        message: typeof data.message === "string" && data.message
          ? data.message
          : "Continued in a fresh text-only session.",
      });
    }
    if (record.kind === "context_cleared") {
      saveBinding(tx, threadId, { nativeId: null, turnId: null, queuePaused: false, error: null });
      saveStatus(tx, threadId, "idle");
      markCustomInstructionsLost(tx, threadId);
      if (typeof data.request_id === "string") saveCommandState(tx, threadId, data.request_id, "completed");
      emit({
        type: "system/operation",
        scope: threadScope(),
        threadId,
        operation: THREAD_CONTEXT_CLEAR_OPERATION,
        operationId: typeof data.request_id === "string" ? data.request_id : `context-clear:${record.sequence}`,
        status: "completed",
        message: "Earlier chat is hidden from the active timeline. Durable history and workspace are unchanged.",
      });
    }
    if (record.kind === "rewind" && typeof data.id === "string") {
      const checkpoints = tx.select({ data: events.data }).from(events).where(and(eq(events.threadId, threadId), eq(events.type, "system/operation"))).all();
      const checkpoint = checkpoints.map((row) => JSON.parse(row.data)).find((event) => event.operation === "checkpoint" && event.metadata?.id === data.before);
      const cutoffRequestId = typeof checkpoint?.metadata?.request_id === "string"
        ? checkpoint.metadata.request_id
        : typeof data.before === "string" ? data.before : undefined;
      const cutoff = cutoffRequestId ? requestedTurns(tx, threadId).get(roomRequestId(cutoffRequestId))?.sequence : undefined;
      if (cutoff !== undefined) {
        const last = tx.select({ sequence: events.sequence }).from(events).where(eq(events.threadId, threadId)).orderBy(desc(events.sequence)).get();
        deleteThreadEventSuffixInTransaction(tx, { threadId, cutoffSequence: cutoff, oldMaxSequence: last?.sequence ?? cutoff });
      }
      saveBinding(tx, threadId, { nativeId: data.id, turnId: null });
      if (typeof data.request_id === "string") saveCommandState(tx, threadId, data.request_id, "completed");
      if (data.replacement) {
        const replacement = z.object({ request_id: z.string(), input: object }).parse(data.replacement);
        const rewind = typeof data.request_id === "string" ? command(tx, data.request_id) : null;
        const original = rewind?.command === "rewind" ? JSON.parse(rewind.input).replacement : undefined;
        const input = original?.request_id === replacement.request_id ? original : replacement.input;
        if (!command(tx, replacement.request_id)) tx.insert(cloudroomCommands).values({ id: replacement.request_id, threadId, command: "prompt", input: JSON.stringify(input), state: "accepted", createdAt: record.timestamp_ms ?? 0 }).run();
      }
      if (data.request_id !== `fork_${threadId}`) emit({ type: "system/operation", scope: threadScope(), threadId, operation: "edit_message", status: "completed", message: "Message edited", operationId: String(data.request_id), metadata: { cutoffSequence: cutoff ?? null, replacementProviderThreadId: data.id } });
      emit({ type: "thread/contextWindowUsage/updated", scope: threadScope(), threadId, providerThreadId: data.id, contextWindowUsage: { usedTokens: null, modelContextWindow: null, estimated: false } });
    }
    if (record.kind === "checkpoint" && typeof data.id === "string" && saved.nativeId) {
      emit({
        type: "system/operation", scope: threadScope(), threadId,
        operation: "checkpoint", status: "completed", message: "Native rewind checkpoint",
        operationId: `${threadId}:${data.id}`,
        metadata: { kind: typeof data.kind === "string" ? data.kind : "turn", id: data.id, request_id: typeof data.request_id === "string" ? data.request_id : null },
      });
    }
    if (record.kind === "child" && saved.nativeId && typeof data.id === "string" && typeof data.request_id === "string") {
      const completed = data.state !== "started";
      const result = data.result && typeof data.result === "object" ? object.parse(data.result) : {};
      const child = tx.select({ threadId: cloudroomThreads.threadId }).from(cloudroomThreads).where(and(eq(cloudroomThreads.coreUrl, saved.coreUrl), eq(cloudroomThreads.sessionId, data.id))).get();
      emit({ type: completed ? "item/delegation/completed" : "item/delegation/progress", scope: threadScope(), threadId, providerThreadId: saved.nativeId,
        item: { type: "delegation", id: `child:${data.id}`, childRef: child?.threadId ?? data.id, label: "Cloud child", background: true,
          status: !completed ? "pending" : data.state === "completed" ? "completed" : "failed",
          ...(typeof result.result === "string" ? { summary: result.result } : {}) } });
    }
    if (record.kind === "usage" && saved.nativeId && (data.contextUsage !== undefined || data.used !== undefined || data.usedTokens !== undefined || data.contextWindow !== undefined)) {
      const context = data.contextUsage && typeof data.contextUsage === "object" ? object.parse(data.contextUsage) : data;
      const used = typeof context.tokens === "number" ? context.tokens : typeof context.used === "number" ? context.used : typeof context.usedTokens === "number" ? context.usedTokens : null;
      const total = typeof context.contextWindow === "number" ? context.contextWindow : typeof context.total === "number" ? context.total : typeof context.modelContextWindow === "number" ? context.modelContextWindow : null;
      // Core reads usage after the turn ends, so a follow-up may already own saved.turnId. Credit the last started turn.
      const usageTurn = lastStartedTurn(tx, threadId);
      emit({
        type: "thread/contextWindowUsage/updated",
        scope: usageTurn ? turnScope(usageTurn) : threadScope(),
        threadId, providerThreadId: saved.nativeId,
        contextWindowUsage: { usedTokens: used, modelContextWindow: total, estimated: isPi(harness) },
      });
      if (data.tokens && data.lastUsage && usageTurn) {
        const totals = object.parse(data.tokens);
        const last = object.parse(data.lastUsage);
        const breakdown = (value: Record<string, unknown>, total: unknown) => ({
          totalTokens: Number(total ?? 0), inputTokens: Number(value.input ?? 0), outputTokens: Number(value.output ?? 0),
          cachedInputTokens: Number(value.cacheRead ?? 0), cacheReadInputTokens: Number(value.cacheRead ?? 0), cacheWriteInputTokens: Number(value.cacheWrite ?? 0), reasoningOutputTokens: 0,
        });
        emit({ type: "thread/tokenUsage/updated", scope: turnScope(usageTurn), threadId, providerThreadId: saved.nativeId,
          tokenUsage: { total: breakdown(totals, totals.total), last: breakdown(last, last.totalTokens), modelContextWindow: total } });
      }
    }
    if (record.kind === "state") {
      const state = z.string().parse(data.state);
      if (state === "starting_turn" && typeof data.request_id === "string") {
        saveBinding(tx, threadId, { turnId: data.request_id });
        const request = command(tx, data.request_id);
        const retryOfFirst = Boolean(request && isRetryOfFirst(request.input));
        saveCommandState(tx, threadId, data.request_id, "running");
        if (request?.command === "prompt" && !JSON.parse(request.input).teleport_handoff && !retryOfFirst && !requestedTurns(tx, threadId).has(roomRequestId(data.request_id))) {
          const switched = switchContinuation(tx, threadId, harness, request);
          if (switched) emit({ type: "system/operation", scope: threadScope(), threadId, operation: THREAD_ACCOUNT_SWITCH_OPERATION, operationId: `account-switch:${data.request_id}`,
            status: "completed", message: `Continued on ${switched.to}.`, metadata: switched });
          const hidden = switched !== null || data.request_id.startsWith("media_recover_");
          emit(promptRequestedEvent(tx, saved, request, undefined, hidden));
        }
        if ((isPi(harness) || isAcpProvider(harness) || harness === "claude-code") && saved.nativeId) {
          const base = { threadId, providerThreadId: saved.nativeId, scope: turnScope(data.request_id) };
          emit({ ...base, type: "turn/started" });
          if (request) emit({ ...base, type: "turn/input/accepted", clientRequestId: roomRequestId(retryOfFirst ? `first_${threadId}` : data.request_id) });
        }
      }
      const status = statusOf(state);
      if (status === null) console.warn(`Cloud thread ${threadId}: unknown Core state "${state}"; its status stays as it was.`);
      else {
        const waiting = status !== "error" && status !== "stopping" && !saved.queuePaused && unstartedTurn(tx, threadId);
        // A wake or harness switch starts an idle thread's agent with nothing to run: it stays idle, so its row neither spins nor jumps up.
        const quietStart = (state === "resuming" || state === "starting" || state === "pending") && !waiting && getThread(tx, threadId)?.status === "idle";
        const request = typeof data.request_id === "string" ? data.request_id : saved.turnId;
        const failure = status === "error" ? {
          ...coreFailure(state, data), step: "core",
          turn: request ? cloudTurnFailure(db, threadId, roomRequestId(request), harness) : undefined,
        } : undefined;
        const entered = !quietStart && saveStatus(tx, threadId, waiting ? "active" : status, failure, record.timestamp_ms);
        // A turn that fails on a live agent leaves the thread idle, one record after the receipt that says it failed.
        if (entered && (status === "error" || (status === "idle" && saved.turnId && command(tx, saved.turnId)?.state === "failed"))) turnedError = true;
        if (entered && status === "error" && !cloudTurnsElsewhere.has(threadId) && ((typeof data.reason === "string" && data.reason.includes(CORE_PLAN_LIMIT)) || receiptPlanLimit)) {
          cloudPlanLimit = true;
        }
      }
      if (status === "error") emit({
        type: "system/error", scope: threadScope(), threadId,
        message: typeof data.reason === "string" ? data.reason : "Cloudroom execution failed",
        ...exitDetail(data),
      });
    }
    if (harness === "claude-code" && data.harness === "claude-code" && saved.nativeId && typeof data.request_id === "string" && turnStarted(tx, threadId, data.request_id)) {
      const base = { threadId, providerThreadId: saved.nativeId, scope: turnScope(data.request_id) };
      const id = typeof data.item_id === "string" ? `${data.request_id}:${data.item_id}` : null;
      if (id && ["text_delta", "thinking_delta", "item_started", "item_completed"].includes(record.kind)) {
        const event = cloudDeltaEvent(record.kind, data, base, id) ?? cloudItemEvent(record.kind, data, base, id);
        if (event) emit(event);
      } else if (data.type === "system" && record.native && object.parse(JSON.parse(record.native)).subtype === "compact_boundary" && command(tx, data.request_id)?.command !== "compact") {
        // Claude compacts by itself when the context fills, or for a typed "/compact <focus>". The compact command's receipt records its own.
        emit({ ...base, type: "thread/compacted" });
      }
    }
    // Claude's background commands live outside turns: one often ends between turns and starts the next by itself.
    const openCommand = (id: string): CloudBackgroundCommand | null => {
      const row = getLatestBackgroundTaskEventRow(tx, { threadId, itemId: id });
      return row?.type === "item/backgroundTask/progress" ? { description: String(JSON.parse(row.data).item?.description ?? ""), startedAt: row.createdAt } : null;
    };
    const commandBase = saved.nativeId ? { threadId, providerThreadId: saved.nativeId, scope: threadScope() } : null;
    const commandFrame = record.kind === "background_task" ? data
      : harness === "claude-code" && data.type === "system" && record.native ? object.parse(JSON.parse(record.native)) : null;
    if (commandFrame && commandBase) {
      const event = cloudBackgroundCommandEvent(commandFrame, commandBase, openCommand, record.timestamp_ms ?? null);
      if (event) emit(event);
    }
    // The agent's process is gone, and its commands with it: Claude never reports how they ended.
    if (record.kind === "state" && commandBase && CLOUD_AGENT_GONE_STATES.includes(String(data.state))) {
      for (const open of listOpenBackgroundTaskItemRowsForThread(tx, { threadId })) {
        const command = openCommand(open.itemId);
        if (command) emit(cloudBackgroundCommandEnd(commandBase, open.itemId, command, "stopped", record.timestamp_ms ?? null));
      }
    }
    const recordTurn = typeof data.request_id === "string" ? data.request_id : saved.turnId;
    if (isPi(harness) && record.native && record.kind !== "native_record" && saved.nativeId && recordTurn && turnStarted(tx, threadId, recordTurn)) {
      const frame = object.parse(JSON.parse(record.native));
      const base = { threadId, providerThreadId: saved.nativeId, scope: turnScope(recordTurn) };
      const latestMessage = () => tx.select({ id: events.itemId }).from(events).where(and(eq(events.threadId, threadId), eq(events.turnId, recordTurn), eq(events.type, "item/started"), eq(events.itemKind, "agentMessage"))).orderBy(desc(events.sequence)).limit(1).get()?.id;
      const contentText = (value: unknown) => {
        const content = object.parse(value).content;
        return Array.isArray(content) ? content.map((part) => { const item = object.parse(part); return item.type === "text" && typeof item.text === "string" ? item.text : ""; }).filter(Boolean).join("\n") : "";
      };
      if (frame.type === "message_start" && object.parse(frame.message).role === "assistant") {
        emit({ ...base, type: "item/started", item: { type: "agentMessage", id: `${recordTurn}:pi:${record.sequence}`, text: "" } });
      } else if (frame.type === "message_update") {
        const update = object.parse(frame.assistantMessageEvent);
        if (["text_delta", "thinking_start", "thinking_delta"].includes(String(update.type))) {
          const id = latestMessage();
          if (!id) throw new CloudroomError("Pi message update has no recorded message start");
          if (update.type === "thinking_start") emit({ ...base, type: "item/started", item: { type: "reasoning", id: `${id}:thinking`, summary: [], content: [] } });
          else emit({ ...base, type: update.type === "text_delta" ? "item/agentMessage/delta" : "item/reasoning/textDelta", itemId: update.type === "text_delta" ? id : `${id}:thinking`, delta: z.string().parse(update.delta) });
        }
      } else if (frame.type === "message_end" && object.parse(frame.message).role === "assistant") {
        const id = latestMessage();
        if (!id) throw new CloudroomError("Pi message completion has no recorded message start");
        const message = object.parse(frame.message);
        const thinking = Array.isArray(message.content) ? message.content.map(part => object.parse(part)).filter(part => part.type === "thinking" && typeof part.thinking === "string").map(part => part.thinking) : [];
        if (thinking.length) emit({ ...base, type: "item/completed", item: { type: "reasoning", id: `${id}:thinking`, summary: [], content: thinking } });
        emit({ ...base, type: "item/completed", item: { type: "agentMessage", id, text: contentText(message) } });
        if (typeof message.errorMessage === "string") emit({ type: "system/error", scope: threadScope(), threadId, message: message.errorMessage });
      } else if (frame.customType === "cloudroom_subagent" || (frame.type === "custom" && frame.customType === "cloudroom_subagent")) {
        let payload: { id?: string; state?: string; result?: string } = {};
        try { payload = JSON.parse(String(frame.content ?? "{}")); } catch { payload = {}; }
        if (typeof payload.id === "string") {
          emit({
            ...base,
            type: payload.state === "completed" ? "item/completed" : "item/started",
            item: {
              type: "delegation",
              id: `${recordTurn}:${payload.id}`,
              childRef: payload.id,
              label: "child",
              status: payload.state === "completed" ? "completed" : "pending",
              background: false,
              ...(typeof payload.result === "string" ? { summary: payload.result } : {}),
            },
          });
        }
      } else if (["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(String(frame.type))) {
        const id = `${recordTurn}:${z.string().parse(frame.toolCallId)}`;
        if (frame.type === "tool_execution_update") emit({ ...base, type: "item/toolCall/progress", itemId: id, message: contentText(frame.partialResult) });
        else emit({ ...base, type: frame.type === "tool_execution_start" ? "item/started" : "item/completed", item: {
          type: "toolCall", id, tool: z.string().parse(frame.toolName), status: frame.type === "tool_execution_start" ? "pending" : frame.isError ? "failed" : "completed",
          ...(frame.args ? { arguments: object.parse(frame.args) } : {}), ...(frame.result ? { result: frame.result } : {}),
        } });
      } else if (frame.type === "compaction_end" && frame.reason !== "manual" && frame.aborted !== true && !frame.errorMessage) {
        // Pi compacts by itself near or over the context limit. The compact command's receipt records a manual one.
        emit({ ...base, type: "thread/compacted" });
      }
    }
    if (isAcpProvider(harness) && saved.nativeId && recordTurn && data.harness === CLOUD_HARNESSES[harness] && turnStarted(tx, threadId, recordTurn)) {
      const base = { threadId, providerThreadId: saved.nativeId, scope: turnScope(recordTurn) };
      const itemId = `${recordTurn}:${String(data.item_id)}`;
      const event = cloudDeltaEvent(record.kind, data, base, itemId) ?? cloudItemEvent(record.kind, data, base, itemId);
      if (event) emit(event);
      else if (record.kind === "warning") emit({ ...base, type: "provider/warning", category: "general", summary: z.string().parse(data.message) });
    }
    if (harness === "codex" && record.native && record.kind !== "native_record") {
      const parsed = nativeFrame.safeParse(JSON.parse(record.native));
      if (parsed.success && saved.nativeId && saved.turnId) {
        const { method, params = {} } = parsed.data;
        // A follow-up can own saved.turnId before its turn starts while the turn before it still runs (shown idle
        // meanwhile, or taken by Codex into that turn): that turn's output stays with it, never dropped (#2022).
        if (codexTurn?.request !== saved.turnId) codexTurn = { request: saved.turnId, turn: owningTurn(tx, threadId, saved.turnId) };
        const turn = method === "turn/started" ? saved.turnId : codexTurn.turn;
        const late = !turn && method !== "error" && !method.startsWith("thread/goal/");
        if ((!params.threadId || params.threadId === saved.nativeId) && !late) {
          const base = { threadId, providerThreadId: saved.nativeId, scope: turnScope(turn ?? saved.turnId) };
          const itemId = (id: unknown) => `${turn ?? saved.turnId}:${z.string().parse(id)}`;
          if (method === "turn/started") {
            emit({ ...base, type: method });
            const request = command(tx, saved.turnId);
            if (request?.command === "prompt") {
              emit({ ...base, type: "turn/input/accepted", clientRequestId: roomRequestId(isRetryOfFirst(request.input) ? `first_${threadId}` : request.id) });
            }
          } else if (method === "turn/completed") {
            const turn = object.parse(params.turn);
            emit({ ...base, type: method, status: turn.status, ...(turn.error ? { error: turn.error } : {}) });
          } else if (["item/started", "item/completed"].includes(method)) {
            const native = object.parse(params.item);
            if (native.type === "subAgentActivity" || native.type === "collabAgentToolCall") {
              const childRef = String(native.agentThreadId ?? (Array.isArray(native.receiverThreadIds) ? native.receiverThreadIds[0] : "") ?? "");
              if (childRef) {
                emit({
                  ...base,
                  type: method === "item/started" ? "item/started" : "item/completed",
                  item: {
                    type: "delegation",
                    id: itemId(native.id),
                    childRef,
                    label: String(native.agentPath ?? native.tool ?? "child"),
                    status: method === "item/started" ? "pending" : "completed",
                    background: native.type === "subAgentActivity",
                  },
                });
              }
            } else {
              const event = codexItemEvent(method, params, base, itemId);
              if (event) emit(event);
            }
          } else if (method.startsWith("item/")) {
            const event = codexItemEvent(method, params, base, itemId);
            if (event) emit(event);
          } else if (method === "thread/compacted") {
            emit({ ...base, type: "thread/compacted" });
          } else if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
            // The same goal card as Local threads (ADR 0137).
            const goal = method === "thread/goal/updated" ? object.parse(params.goal) : null;
            emit({
              threadId, providerThreadId: saved.nativeId, scope: threadScope(), type: "thread/extensionState/updated", kind: LEGACY_CODEX_GOAL_EXTENSION_KIND,
              payload: goal && { objective: goal.objective, status: goal.status, tokenBudget: goal.tokenBudget ?? null, tokensUsed: goal.tokensUsed, timeUsedSeconds: goal.timeUsedSeconds },
            });
          } else if (method === "hook/completed") {
            const reason = commandGuardBlockReason(params);
            if (reason) emit({ ...base, type: "provider/warning", category: "general", summary: reason });
          } else if (method === "error") {
            const error = object.parse(params.error);
            // Like Local, a started turn owns its errors (#949): a turn that recovers folds its retries into its work, and
            // a failed one ends on its error card, not on a stale Reconnecting row.
            const scope = turn === saved.turnId ? base.scope : threadScope();
            emit({ type: "system/error", scope, threadId, ...codexErrorFrameFields(z.string().parse(error.message), error, params.willRetry, codexOutage) });
          }
        }
      }
    }
    const writes: AppendStoredThreadEventArgs[] = [];
    const useLiveRam = Boolean(liveStreamBuffer && !showingEarlier.has(threadId));
    for (const event of projected) {
      if ((event.type === "item/completed" || event.type === "item/backgroundTask/completed") && "status" in event.item && event.item.status === "completed")
        noteSlowRun(tx, { threadId, itemId: event.item.id }, record.timestamp_ms ?? Date.now());
      if (useLiveRam && liveStreamBuffer) {
        const fields = deriveStoredEventItemFields(event);
        const turnId = event.scope.kind === "turn" ? event.scope.turnId : null;
        if (isLiveStreamEventType(event.type)) {
          const livePayload = {
            createdAt: record.timestamp_ms,
            data: JSON.stringify(event),
            itemId: fields.itemId,
            itemKind: fields.itemKind,
            parentToolCallId: fields.parentToolCallId,
            providerThreadId: saved.nativeId,
            scopeKind: event.scope.kind,
            threadId,
            turnId,
            type: event.type,
          };
          pendingLiveOps.push(() => liveStreamBuffer.push(livePayload));
          inTxLiveDeltas.push({
            itemId: fields.itemId,
            turnId,
            args: { threadId, environmentId: null, providerThreadId: saved.nativeId, createdAt: record.timestamp_ms, type: event.type, scope: event.scope, data: event } as AppendStoredThreadEventArgs,
          });
          continue;
        }
        if (event.type === "item/completed" || event.type === "item/backgroundTask/completed") {
          if (fields.itemId) clearedItemsInTx.add(fields.itemId);
          pendingLiveOps.push(() => liveStreamBuffer.clearItem(threadId, fields.itemId));
        } else if (event.type === "turn/completed") {
          // Preserve partial streamed replies if the turn ended without item/completed (e.g. Stop or failure).
          materializeBufferedLiveDeltasInTransaction(tx, liveStreamBuffer, {
            skipItemIds: clearedItemsInTx,
            threadId,
            turnId,
          });
          const flushedItemIds = new Set<string>();
          for (const delta of inTxLiveDeltas) {
            if (turnId !== null && delta.turnId !== turnId) continue;
            if (delta.itemId !== null && clearedItemsInTx.has(delta.itemId)) continue;
            writes.push(delta.args);
            if (delta.itemId !== null) flushedItemIds.add(delta.itemId);
          }
          for (const id of flushedItemIds) clearedItemsInTx.add(id);
          pendingLiveOps.push(() => liveStreamBuffer.clearTurn(threadId, turnId));
        }
      }
      const joined = held.piece && joinStreamDeltas(held.piece.data as ThreadEvent, event);
      if (held.piece && joined) { held.piece = { ...held.piece, data: joined } as AppendStoredThreadEventArgs; continue; }
      writes.push(...takeHeld());
      const args = { threadId, environmentId: null, providerThreadId: saved.nativeId, createdAt: record.timestamp_ms, type: event.type, scope: event.scope, data: event } as AppendStoredThreadEventArgs;
      if (isStreamDeltaEvent(event)) held.piece = args;
      else writes.push(args);
    }
    if (liveStreamBuffer && (record.kind === "rewind" || record.kind === "context_cleared")) {
      pendingLiveOps.push(() => liveStreamBuffer.clearThread(threadId));
      inTxLiveDeltas.length = 0;
    }
    appendThreadEventsInTransaction(tx, writes);
    if (record.kind === "rewind" || projected.some((event) => event.type === "turn/started")) codexTurn = null;
    saveBinding(tx, threadId, { cursor: record.sequence, error: null });
    advanced = true;
    return projected.map((event) => event.type);
    });
    appendThreadEventsInTransaction(tx, takeHeld());
    // Retire the website cursor in the same commit, before a switch can reset the live cursor.
    if (advanced && !showingEarlier.has(threadId) && historyProgress(db, threadId)) saveHistoryProgress(db, threadId);
    if (pendingLiveOps.length > 0) {
      runAfterTransactionCommit(tx, () => {
        for (const op of pendingLiveOps) op();
      });
    }
    return types;
  });
  if (latestRateLimits.current !== null) {
    emitPluginProviderRateLimits(threadId, latestRateLimits.current.rateLimits, latestRateLimits.current.observedAtMs);
  }
  if (cloudPlanLimit && getThread(db, threadId)?.status === "error") {
    emitPluginTurnFailed(threadId);
  } else if ((turnedError || receiptErrors.length > 0) && !cloudTurnsElsewhere.has(threadId) && !showingEarlier.has(threadId)) {
    announceCloudTurnFailed(threadId);
  }
  const captureReceiptFailure = !turnedError && !cloudTurnsElsewhere.has(threadId);
  for (const receiptError of receiptErrors) {
    noteCloudReceiptError(threadId, receiptError, captureReceiptFailure);
  }
  return types;
}
