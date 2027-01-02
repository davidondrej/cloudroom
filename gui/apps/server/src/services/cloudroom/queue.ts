import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, win32 } from "node:path";
import { eq, max } from "drizzle-orm";
import { cloudroomCommands, getThreadSpeed, type DbQueryConnection } from "@cloudroom/db";
import { childReportMentions, isCloudroomNote, serviceTierSchema, threadQueuedMessageSchema, type PromptInput, type ServiceTier, type Thread, type ThreadQueuedMessage } from "@cloudroom/domain";
import type { SendMessageResponse } from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import type { CloudroomClient } from "./client.js";
import { appRequestId, byGuest } from "./cloud-threads.js";
import { automaticReasoning, cloudOffersTier, cloudPromptLimit, commandReasoning, feature, harnessProfile, promptPayload, type Capabilities, type CloudMessageRequest } from "./protocol.js";
import { startsWork } from "./protocol.js";
import type { CloudRuntime } from "./runtime.js";
import { sandboxThread } from "./sandboxes.js";
import { binding, command, commands, effectivePrompt, queuedPrompts, saveCommandState, sessionThreads, teleportBlocked, unstartedTurn, type Binding, type Command } from "./store.js";

export interface QueueHooks {
  deliver: (threadId: string) => Promise<void>;
  send: (thread: Thread, payload: CloudMessageRequest, options?: { skipPluginMentionResolution?: boolean; beforeEnqueue?: () => () => void }) => Promise<SendMessageResponse>;
  control: (threadId: string, action: "stop" | "resume", offline?: boolean, sendNow?: string) => Promise<void>;
}

/** Owns the durable Cloud command outbox, attachment uploads, and queued-message CRUD. */
export class CloudQueue {
  constructor(private readonly rt: CloudRuntime, private readonly hooks: QueueHooks) {}

  prompts(threadId: string, preloaded?: Command[]) {
    return (preloaded ?? commands(this.rt.host.db, threadId)).filter((item) => item.command === "prompt" && !JSON.parse(item.input).teleport_handoff);
  }

  currentReasoning(threadId: string, saved: Binding, preloadedPrompts?: Command[]): string {
    const thread = this.rt.host.getThread(threadId);
    const effort = thread?.reasoningLevelOverride ?? commandReasoning((preloadedPrompts ?? this.prompts(threadId)).at(-1)?.input ?? "") ?? saved.reasoning;
    return automaticReasoning(thread?.providerId ?? "", saved.model, effort, sandboxThread(saved.coreUrl) ? this.rt.sandboxCapabilities : this.rt.lastCapabilities);
  }

  /** The speed Core has for this session. An older Core refuses a pick, and a new session starts without one. */
  private coreSpeed(threadId: string): ServiceTier {
    const session = binding(this.rt.host.db, threadId)?.sessionId;
    const picks = commands(this.rt.host.db, threadId).filter((item) => item.command === "model" && ["accepted", "completed"].includes(item.state)).map((item) => JSON.parse(item.input));
    return picks.filter((pick) => pick.service_tier && pick.session === session).at(-1)?.service_tier ?? "default";
  }

  /** The thread's speed while Core doesn't have it, so messages carry it. */
  unsharedSpeed(threadId: string): ServiceTier | undefined {
    const speed = getThreadSpeed(this.rt.host.db, threadId);
    return speed && speed !== this.coreSpeed(threadId) ? speed : undefined;
  }

  /** Fast belongs to the thread, like a picked effort: saved here at once, and queued for Core ahead of the next work.
   *  Without a pick, it only tells a session that doesn't have the thread's speed yet. */
  saveSpeed(thread: Thread, picked?: ServiceTier, tx: DbQueryConnection = this.rt.host.db): void {
    const before = getThreadSpeed(this.rt.host.db, thread.id) ?? "default", speed = picked ?? before;
    if (speed !== before || speed !== this.coreSpeed(thread.id)) this.insertCommand(tx, thread, randomUUID(), "model", { service_tier: speed });
    this.rt.host.setExecutionOverride({ threadId: thread.id, serviceTierOverride: speed }, tx);
  }

  /** A picked speed: every turn from the next one runs at it, whoever starts it. */
  async updateSpeed(thread: Thread, speed: ServiceTier): Promise<void> {
    const saved = binding(this.rt.host.db, thread.id);
    if (!saved || thread.archivedAt || thread.deletedAt) throw new ApiError(409, "thread_not_writable", "Thread is archived or deleted");
    await this.rt.requireOwnThread(saved);
    const known = sandboxThread(saved.coreUrl) ? await this.rt.savedCapabilities() : this.rt.lastCapabilities;
    if (known && !cloudOffersTier(harnessProfile(known, thread.providerId), speed, saved.model)) throw new ApiError(400, "cloudroom_unsupported", "Cloud does not offer this speed for the model");
    this.saveSpeed(thread, speed);
    if (saved.sessionId) void this.hooks.deliver(thread.id).catch(() => {});
  }

  retryReasoning(harness: string, saved: Binding, capabilities: Capabilities): string {
    // Older Core stores effort picks only in the override. Without a session, replay the original start.
    const pick = harness === "uncensored" && saved.sessionId ? this.rt.host.getExecutionOverride(saved.threadId)?.reasoningLevelOverride : null;
    return automaticReasoning(harness, saved.model, pick ?? saved.reasoning, capabilities);
  }

  enqueue(threadId: string, id: string, action: Command["command"], input: object, at?: number): void {
    const previous = command(this.rt.host.db, id);
    if (previous) {
      const { customInstructions: _instructions, workspaceContext: _workspace, ...original } = JSON.parse(previous.input);
      if (previous.threadId !== threadId || previous.command !== action || JSON.stringify(original) !== JSON.stringify(input)) {
        throw new ApiError(409, "request_conflict", "Request ID was already used with different content");
      }
      return;
    }
    const thread = this.rt.host.getThread(threadId);
    if (!thread || !binding(this.rt.host.db, threadId)) throw new ApiError(409, "cloudroom_missing_binding", "Cloud session is unavailable");
    // Work or a clear for a child its parent's connect closed for Core's archive (#4560), sent on its way before that:
    // the child opens again here in the same step, with Core's restore saved ahead of it, so it never runs hidden. An
    // archive since (the user's) has another `archivedAt`.
    if (
      thread.archivedAt === this.rt.peek(threadId)?.coreArchive &&
      !thread.deletedAt &&
      (action === "clear" ||
        startsWork({
          command: action,
          input: JSON.stringify(input),
        } as Command))
    ) {
      this.rt.sync.local?.unarchive(thread);
      void this.rt.hooks
        .restore?.(threadId)
        .catch((error: unknown) =>
          this.rt.host.warn(
            "A reopened Cloud child could not be restored in Cloud",
            error,
            { threadId },
          ),
        );
    }
    this.insertCommand(this.rt.host.db, thread, id, action, input, at);
    this.rt.notify(threadId);
  }

  insertCommand(db: DbQueryConnection, thread: Thread, id: string, action: Command["command"], input: object, at?: number): void {
    const createdAt = at ?? Math.max(Date.now(), (db.select({ at: max(cloudroomCommands.createdAt) }).from(cloudroomCommands).where(eq(cloudroomCommands.threadId, thread.id)).get()?.at ?? 0) + 1);
    db.insert(cloudroomCommands).values({ id, threadId: thread.id, command: action, input: JSON.stringify(this.rt.host.snapshotInstructions(db, thread, action, input)), createdAt }).run();
  }

  async uploadAttachments(
    client: CloudroomClient,
    sessionId: string,
    promptId: string,
    attachments: { name: string; kind: "image" | "file"; localPath?: string; path?: string; id?: string }[],
    projectId: string,
    parts: boolean,
  ) {
    const uploaded = [];
    for (const [index, attachment] of attachments.entries()) {
      if (attachment.path) { uploaded.push({ id: attachment.id, name: attachment.name, kind: attachment.kind, path: attachment.path }); continue; }
      if (!attachment.localPath) continue;
      const root = join(this.rt.host.config.dataDir, "attachments", projectId);
      const candidate = attachment.localPath.startsWith("/") || (process.platform === "win32" && win32.isAbsolute(attachment.localPath)) ? attachment.localPath : join(root, attachment.localPath);
      const bytes = await readFile(candidate);
      const attachmentId = `${promptId}a${index}`;
      const id = attachmentId.length <= 64 ? attachmentId : createHash("sha256").update(attachmentId).digest("hex");
      const name = attachment.name.replace(/[^a-zA-Z0-9._-]+/g, "-") || "attachment";
      // Cores with upload_parts take files in pieces small enough for every sandbox proxy.
      const accepted = parts
        ? await client.attachInParts(sessionId, id, name, attachment.kind, bytes)
        : await client.attach(sessionId, id, name, attachment.kind, { body: new Blob([bytes]).stream(), length: bytes.byteLength });
      const input = accepted.receipt.input as { id?: string; path?: string };
      uploaded.push({ id: input.id ?? accepted.receipt.request_id, name: attachment.name, kind: attachment.kind, path: String(input.path ?? "") });
    }
    return uploaded;
  }

  async queueMessage(thread: Thread, payload: CloudMessageRequest, options?: { beforeEnqueue?: () => () => void }) {
    if (teleportBlocked(this.rt.host.db, thread.id)) throw new ApiError(409, "teleport_in_progress", "Messages are disabled until Teleport finishes.");
    const id = await this.rt.requestId(thread.id, payload.requestId);
    await this.hooks.send(thread, { ...payload, requestId: id }, options);
    return this.queuedMessage(binding(this.rt.host.db, thread.id)!, command(this.rt.host.db, id)!, thread.providerId);
  }

  queue(threadId: string, providerId?: string) {
    const saved = binding(this.rt.host.db, threadId);
    if (!saved) return [];
    const prompts = queuedPrompts(this.rt.host.db, threadId);
    if (!prompts.length) return [];
    const provider = providerId ?? (saved.model.startsWith("uncensored/") ? "uncensored" : "");
    return prompts.map((c) => this.queuedMessage(saved, c, provider));
  }

  /** The queue for the app, which marks what Cloud may have run while this app was away (docs/scopes/queue.md). The app
   *  is sure once the thread's live stream has answered, or it has read the history its sleeping sandbox saved. A message
   *  still on its way to Cloud, or one a Stop holds for the user, always waits. */
  listed(threadId: string, providerId?: string): ThreadQueuedMessage[] {
    const queue = this.queue(threadId, providerId), saved = binding(this.rt.host.db, threadId), entry = this.rt.peek(threadId);
    if (!queue.length || !saved || saved.queuePaused) return queue;
    const ran = entry?.stream?.ran, sure = ran !== undefined || entry?.historyState === `${saved.sessionId}:${saved.cursor}`;
    const waits = (id: string) => sure ? !ran?.includes(id) : command(this.rt.host.db, id)?.state === "sending";
    return queue.map((message) => waits(message.id) ? message : { ...message, mayHaveRun: true });
  }

  private queuedMessage(saved: Binding, c: Command, provider: string) {
    const stored = effectivePrompt(this.rt.host.db, saved.threadId, c.id, true) as { text?: string; content?: PromptInput[]; revision?: number; service_tier?: string; hard_queue?: boolean; wait_until?: number };
    const revision = stored.revision ?? 1;
    // A child's report may wait for the thread's other agents (docs/scopes/queue.md), unless a Stop holds the queue.
    const text = stored.text ?? "";
    const system = isCloudroomNote(c.id, text), sendAt = system && !saved.queuePaused && stored.wait_until && stored.wait_until > Date.now() ? stored.wait_until : null;
    const capabilities = sandboxThread(saved.coreUrl) ? this.rt.sandboxCapabilities : this.rt.lastCapabilities;
    return threadQueuedMessageSchema.parse({
      id: c.id, threadId: saved.threadId, initiator: system ? "system" : "user", senderThreadId: null,
      content: Array.isArray(stored.content) ? stored.content : [{ type: "text", text, mentions: system ? childReportMentions(text, (id) => sessionThreads(this.rt.host.db, [id]).get(id)) : [] }],
      model: saved.model, reasoningLevel: automaticReasoning(provider, saved.model, commandReasoning(c.input) ?? saved.reasoning, capabilities), permissionMode: "full",
      serviceTier: serviceTierSchema.catch("default").parse(stored.service_tier ?? getThreadSpeed(this.rt.host.db, saved.threadId)),
      ...(stored.hard_queue ? { hardQueue: true } : {}),
      sendAt, waitingOn: sendAt ? { kind: "time" } : null, failureReason: null, payload: { kind: "inline" },
      editable: (c.state === "sending" || c.state === "accepted") && capabilities?.queue_edit === true,
      pausedByStop: this.stopHeld(saved), createdAt: c.createdAt, updatedAt: c.createdAt + revision - 1,
    });
  }

  paused(threadId: string): boolean {
    const saved = binding(this.rt.host.db, threadId);
    return saved ? this.stopHeld(saved) : false;
  }

  /** Stop pauses Core's queue until a resume, even across turns Core starts itself (#967). Only the session that Stop
   *  paused shows it, and a resume sent after that Stop, still on its way, already lifts it. Delivery never reads this. */
  private stopHeld(saved: Binding): boolean {
    const stop = this.rt.peek(saved.threadId)?.stopReceipt;
    return saved.queuePaused && stop?.session === saved.sessionId && !commands(this.rt.host.db, saved.threadId).some((c) => c.command === "resume" && c.createdAt >= stop.at && ["sending", "accepted"].includes(c.state) && !JSON.parse(c.input).keep_paused);
  }

  async editQueued(thread: Thread, queuedMessageId: string, payload: { input: PromptInput[]; expectedUpdatedAt: number }) {
    const saved = binding(this.rt.host.db, thread.id);
    const current = command(this.rt.host.db, queuedMessageId);
    if (!saved || !current || current.threadId !== thread.id || current.command !== "prompt" || (current.state !== "sending" && current.state !== "accepted")) {
      throw new ApiError(404, "invalid_request", "Queued message not found");
    }
    const capabilities = await this.rt.queueCapabilities(saved);
    if (!feature(capabilities, "queue_edit")) throw new ApiError(409, "cloudroom_unsupported", "Cloud queue editing is not enabled.");
    const stored = effectivePrompt(this.rt.host.db, thread.id, current.id, true);
    const revision = Number(stored.revision ?? 1);
    const expectedRevision = payload.expectedUpdatedAt - current.createdAt + 1;
    const resolvedInput = await this.rt.host.resolvePluginMentions(payload.input, thread.id, typeof stored.sender_thread_id === "string" ? stored.sender_thread_id : undefined);
    const parsed = promptPayload(resolvedInput, thread.providerId, capabilities.attachments && (harnessProfile(capabilities, thread.providerId)?.attachments ?? true), cloudPromptLimit(capabilities));
    const reasoning = automaticReasoning(thread.providerId, saved.model, typeof stored.reasoning === "string" ? stored.reasoning : saved.reasoning, capabilities);
    const input = { target_request_id: queuedMessageId, expected_revision: expectedRevision, ...parsed, reasoning, service_tier: stored.service_tier };
    const id = appRequestId(await this.rt.me(), `qe_${createHash("sha256").update(JSON.stringify([thread.id, input])).digest("hex").slice(0, 60)}`);
    const previous = command(this.rt.host.db, id);
    if (expectedRevision !== revision && !previous) throw new ApiError(409, "invalid_request", "Queued message changed since editing began");
    this.enqueue(thread.id, id, "edit", input);
    const delivery = this.hooks.deliver(thread.id);
    if (current.state === "accepted") await delivery;
    else void delivery.catch(() => {});
    const outcome = command(this.rt.host.db, id)?.state;
    if (outcome !== "accepted" && outcome !== "completed" && !(outcome === "sending" && current.state === "sending")) {
      throw new ApiError(409, "cloudroom_command_failed", "The queue edit was not confirmed. Refresh the queue before retrying.");
    }
    return this.queuedMessage(binding(this.rt.host.db, thread.id)!, command(this.rt.host.db, queuedMessageId)!, thread.providerId);
  }

  async cancelQueued(thread: Thread, queuedMessageId: string) {
    const saved = binding(this.rt.host.db, thread.id);
    const current = command(this.rt.host.db, queuedMessageId);
    // Only a queued message: never the first prompt or the turn the thread is on, which the chat already shows.
    if (!saved || !current || current.threadId !== thread.id || current.command !== "prompt" || (current.state !== "sending" && current.state !== "accepted")
      || current.id === `first_${thread.id}` || current.id === saved.turnId || JSON.parse(current.input).teleport_handoff) {
      throw new ApiError(404, "invalid_request", "Queued message not found");
    }
    await this.rt.requireOwnThread(saved);
    // Before its session starts, Core has never seen a follow-up, so it is removed here without waking anything (#866).
    // Read from saved state, whatever the thread's status: a failed start hides its queue but a retry still sends it.
    // Check and write with no await between: delivery saves the session before it reads which prompts to send.
    const target = command(this.rt.host.db, queuedMessageId);
    if (!binding(this.rt.host.db, thread.id)?.sessionId && target?.state === "sending") {
      saveCommandState(this.rt.host.db, thread.id, queuedMessageId, "cancelled");
      return this.rt.notify(thread.id);
    }
    if (!feature(await this.rt.queueCapabilities(saved), "queue_cancel")) throw new ApiError(409, "cloudroom_unsupported", "Cloud queue cancellation is not enabled.");
    const id = randomUUID();
    this.enqueue(thread.id, id, "cancel", { target_request_id: queuedMessageId });
    const delivery = this.hooks.deliver(thread.id);
    // A message Core never confirmed is not sent while its delete is on its way, so that delete is done once saved.
    if (command(this.rt.host.db, queuedMessageId)?.state === "sending") return void delivery.catch(() => {});
    // One Core holds waits for Core's answer. A sandbox that can't take the delete yet gets it once it can: it is
    // saved, and the message stays out of the queue meanwhile. Other work failing in the same pass is not this delete's.
    await delivery.catch((error: unknown) => {
      if (command(this.rt.host.db, id)?.state === "sending" && !(error instanceof ApiError && error.status === 503)) throw error;
    });
    if (command(this.rt.host.db, id)?.state === "failed") throw new ApiError(409, "queued_message_started", "Too late: the agent already started this message.");
  }

  /** Settles a delete Core refused. True when Core never confirmed the message, or it is deleted already: the delete
   *  wins and the message is never sent. False when Core took the message, so only Core can delete it. */
  dropUnsent(threadId: string, cancel: Command): boolean {
    return this.rt.host.db.transaction((tx) => {
      const target = command(tx, JSON.parse(cancel.input).target_request_id);
      if (target?.threadId !== threadId || !["sending", "cancelled"].includes(target.state)) return false;
      if (target.state === "sending") {
        saveCommandState(tx, threadId, target.id, "cancelled");
        // It may have carried the custom instructions; the next message must.
        if (JSON.parse(target.input).customInstructions) this.rt.host.markInstructionsLost(tx, threadId);
      }
      saveCommandState(tx, threadId, cancel.id, "completed");
      return true;
    });
  }

  async reorderQueued(thread: Thread, request: { queuedMessageId: string; previousQueuedMessageId: string | null; nextQueuedMessageId: string | null }) {
    const saved = binding(this.rt.host.db, thread.id);
    const queue = this.queue(thread.id, thread.providerId);
    if (!saved || !queue.some((item) => item.id === request.queuedMessageId)) throw new ApiError(404, "invalid_request", "Queued message not found");
    const capabilities = await this.rt.queueCapabilities(saved);
    if (!feature(capabilities, "queue_reorder")) throw new ApiError(409, "cloudroom_unsupported", "Update the cloud core to reorder queued messages.");
    const order = queue.map((item) => item.id).filter((id) => id !== request.queuedMessageId);
    const neighbor = request.previousQueuedMessageId ?? request.nextQueuedMessageId;
    if (neighbor !== null && !order.includes(neighbor)) throw new ApiError(409, "invalid_request", "Queued message order changed");
    order.splice(request.previousQueuedMessageId !== null ? order.indexOf(request.previousQueuedMessageId) + 1 : request.nextQueuedMessageId !== null ? order.indexOf(request.nextQueuedMessageId) : 0, 0, request.queuedMessageId);
    if (order.every((id, index) => id === queue[index]!.id)) return queue;
    const id = randomUUID();
    this.enqueue(thread.id, id, "reorder", { order });
    await this.hooks.deliver(thread.id);
    const outcome = command(this.rt.host.db, id)?.state;
    if (outcome !== "accepted" && outcome !== "completed") throw new ApiError(409, "cloudroom_command_failed", "The queue reorder was not confirmed. Refresh the queue before retrying.");
    return this.queue(thread.id, thread.providerId);
  }

  async sendQueued(thread: Thread, queuedMessageId: string): Promise<SendMessageResponse> {
    const saved = binding(this.rt.host.db, thread.id);
    const queue = this.queue(thread.id, thread.providerId);
    const queued = queue.find((item) => item.id === queuedMessageId);
    if (!saved || !queued) {
      // Core may deliver a queued prompt before its send arrives (#1203). Say so, and never send it again. `running`
      // only means the turn is starting: preparing it can still fail before the harness gets the prompt.
      const sent = command(this.rt.host.db, queuedMessageId);
      if (saved && sent?.threadId === thread.id && sent.command === "prompt" && ["delivered", "completed", "interrupted"].includes(sent.state)) return { ok: true, delivery: "sent" };
      throw new ApiError(404, "invalid_request", "Queued message not found");
    }
    const active = thread.status === "active" && saved.turnId !== null && !unstartedTurn(this.rt.host.db, thread.id);
    if (active) {
      const capabilities = await this.rt.queueCapabilities(saved);
      if (feature(capabilities, "steer") && feature(capabilities, "queue_cancel") && harnessProfile(capabilities, thread.providerId)?.steer !== false) {
        // A teammate's message stays theirs under this app's own request ID.
        await this.hooks.send(thread, { mode: "steer", input: queued.content, fromComposer: true, ...(byGuest(queuedMessageId) ? { requestId: `guest_${randomUUID()}` } : {}) }, { skipPluginMentionResolution: true });
        await this.cancelQueued(thread, queuedMessageId).catch(() => {});
        return { ok: true, delivery: "sent" };
      }
    }
    if (queue[0]!.id !== queuedMessageId) throw new ApiError(409, "invalid_request", "This Cloud agent sends queued messages in order. Send or delete the earlier messages first.");
    // Over a plan limit this fails as a whole, never cancelling the message to send.
    if (active) await this.hooks.control(thread.id, "stop", false);
    await this.hooks.control(thread.id, "resume", true, queued.hardQueue ? queuedMessageId : undefined);
    return { ok: true, delivery: "queued", queuedMessage: { ...queued, pausedByStop: false } };
  }
}
