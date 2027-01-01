import {
  CLOUD_AGENT_GONE_STATES,
  PROMPT_HISTORY_ENTRY_LIMIT,
  THREAD_CONTEXT_CLEAR_OPERATION,
  cloudBackgroundCommandEnd,
  cloudBackgroundCommandEvent,
  type CloudBackgroundCommand,
  cloudDeltaEvent,
  cloudItemEvent,
  codexItemEvent,
  encodeClientTurnRequestIdNumber,
  isCloudroomNote,
  isStoredFile,
  promptInputSchema,
  takeVisiblePromptHistoryEntries,
  threadEventSchema,
  threadScope,
  turnScope,
  upgradeLegacyToolItem,
  type CompletedTurnDisplay,
  type PromptHistoryEntry,
  type PromptInput,
} from "@cloudroom/domain";
import {
  buildThreadTimelineFromEvents,
  buildThreadTimelineTurnDetailsFromEvents,
  type ThreadEventWithMeta,
} from "@cloudroom/thread-view";
import type { TimelineRow } from "@cloudroom/server-contract";

export interface CloudRecord {
  sequence: number;
  kind: string;
  timestamp_ms: number | null;
  data: unknown;
  native?: unknown;
}

type Data = Record<string, unknown>;
const object = (value: unknown): Data =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Data)
    : {};
const text = (value: unknown) => (typeof value === "string" ? value : "");
const FINISHED = [
  "completed",
  "failed",
  "interrupted",
  "unknown",
  "unknown_after_restart",
];
const WORKING = ["starting", "starting_turn", "running", "resuming"];
const PROVIDER_THREAD = "cloud";
const HIDDEN =
  /\n?<cloudroom_custom_instructions>[\s\S]*?<\/cloudroom_custom_instructions>|\n*\[Cloud (?:workspace context|fork)\]\n[\s\S]*$/g;

function requestNumber(id: string) {
  let hash = 0x811c9dc5;
  let high = 0;
  for (let index = 0; index < id.length; index++) {
    hash = Math.imul(hash ^ id.charCodeAt(index), 0x01000193) >>> 0;
    high = (high * 31 + id.charCodeAt(index)) % 0x10000;
  }
  return encodeClientTurnRequestIdNumber({ value: high * 0x100000000 + hash });
}

const ATTACHMENT_MARKER = "/.cloudroom/attachments/";
const SAFE_SEGMENT = /^[^/\\]+$/;

function workspaceFromStart(input: Data): string | null {
  const workspace = text(input.workspace);
  if (workspace === "root") return "/code";
  const name = text(input.workspace_name) || workspace;
  if (!name || name === "." || name === ".." || !SAFE_SEGMENT.test(name)) {
    return null;
  }
  return `/code/${name}`;
}

function workspaceFromAttachmentPath(path: string): string | null {
  if (!path.startsWith("/")) return null;
  const idx = path.indexOf(ATTACHMENT_MARKER);
  return idx > 0 ? path.slice(0, idx) : null;
}

function attachmentParts(attachments: unknown): Data[] {
  if (!Array.isArray(attachments)) return [];
  const out: Data[] = [];
  for (const raw of attachments) {
    const att = object(raw);
    const path = text(att.path);
    if (!path) continue;
    const name = text(att.name);
    out.push(
      att.kind === "image"
        ? { type: "localImage", path }
        : { type: "localFile", path, ...(name ? { name } : {}) },
    );
  }
  return out;
}

function promptInput(input: Data) {
  const parts = Array.isArray(input.content) ? input.content.map(object) : [];
  const content = parts
    .map((part) =>
      part.type === "text"
        ? { ...part, text: text(part.text).replace(HIDDEN, "") }
        : part,
    )
    .filter((part) => part.type !== "text" || text(part.text).trim());
  const hasLocal = content.some(
    (part) =>
      part.type === "localImage" ||
      (part.type === "localFile" && !isStoredFile(part)),
  );
  const attached = hasLocal ? [] : attachmentParts(input.attachments);
  const cleaned = text(input.text).replace(HIDDEN, "");
  const out: Data[] = content.length
    ? [...content]
    : cleaned.trim()
      ? [{ type: "text", text: cleaned, mentions: [] }]
      : [];
  out.push(...attached);
  return out.length ? out : [{ type: "text", text: cleaned, mentions: [] }];
}

function parsePromptInput(input: Data): PromptInput[] {
  const out: PromptInput[] = [];
  for (const part of promptInput(input)) {
    const parsed = promptInputSchema.safeParse(part);
    if (parsed.success) out.push(parsed.data);
  }
  return out.length
    ? out
    : [{ type: "text", text: promptText(input), mentions: [] }];
}

export const promptText = (input: Data) =>
  promptInput(input)
    .map((part) =>
      part.type === "text" && part.visibility !== "agent-only"
        ? text(part.text)
        : "",
    )
    .join("\n")
    .trim();

export class CloudThreadEvents {
  readonly events: ThreadEventWithMeta[] = [];
  state = "idle";
  cursor = 0;
  model = "";
  /** The thread's speed, as last picked. */
  speed = "";
  workspacePath: string | null = null;
  private workspaceExact = false;
  /** `waitUntil`: a child's report waits for the thread's other agents until then (docs/scopes/queue.md). */
  readonly waiting = new Map<
    string,
    { text: string; content: PromptInput[]; at: number; waitUntil: number }
  >();
  waitingVersion = 0;
  /** A Stop holds the queue until a resume. */
  queuePaused = false;
  /** A command waits for the user's computer to take it (`command_waiting`, core/src/mac/away.rs). */
  commandWaiting = false;
  private remember(
    requestId: string,
    item: { text: string; content: PromptInput[]; at: number; waitUntil: number },
  ) {
    this.waiting.set(requestId, item);
    this.waitingVersion++;
  }

  private pauseQueue(paused: boolean) {
    if (this.queuePaused !== paused) this.waitingVersion++;
    this.queuePaused = paused;
  }

  private forget(requestId: string) {
    if (this.waiting.delete(requestId)) this.waitingVersion++;
  }

  readonly promptLog: { requestId: string; text: string }[] = [];
  private readonly prompts = new Map<string, Data>();
  private readonly started = new Set<string>();
  // Background commands that started and have not ended, by item ID.
  private readonly commands = new Map<string, CloudBackgroundCommand>();
  private turnId: string | null = null;
  private piReply: { id: string; turnId: string; text: string } | null = null;

  constructor(private readonly threadId: string) {}

  private closePiReply(): unknown[] {
    const reply = this.piReply;
    this.piReply = null;
    return reply
      ? [
          {
            threadId: this.threadId,
            providerThreadId: PROVIDER_THREAD,
            scope: turnScope(reply.turnId),
            type: "item/completed",
            item: { type: "agentMessage", id: reply.id, text: reply.text },
          },
        ]
      : [];
  }

  add(records: readonly CloudRecord[]): boolean {
    const before = this.events.length;
    const previousState = this.state;
    for (const record of records) {
      if (record.sequence <= this.cursor) continue;
      this.cursor = record.sequence;
      for (const raw of this.project(record)) {
        const event = object(raw);
        const upgraded =
          event.type === "item/started" || event.type === "item/completed"
            ? upgradeLegacyToolItem(event.item)
            : event.item;
        const parsed = threadEventSchema.safeParse(
          upgraded === event.item ? raw : { ...event, item: upgraded },
        );
        if (!parsed.success) continue;
        const seq = this.events.length + 1;
        this.events.push({
          event: parsed.data,
          meta: {
            id: `${this.threadId}:${seq}`,
            seq,
            createdAt: record.timestamp_ms ?? Date.now(),
          },
        });
      }
    }
    return this.events.length !== before || this.state !== previousState;
  }

  get working() {
    return WORKING.includes(this.state);
  }

  get activeBackgroundCommandCount() {
    return this.commands.size;
  }

  private project(record: CloudRecord): unknown[] {
    if (record.kind === "secret_request" || record.kind === "gpu_request" || record.kind === "sandbox_resize_request" || record.kind === "access_unlock_request") {
      return [];
    }
    if (record.kind === "context_cleared") {
      this.pauseQueue(false);
      const out = this.closePiReply();
      this.state = "idle";
      this.turnId = null;
      const reqId = text(object(record.data).request_id);
      out.push({
        type: "system/operation",
        scope: threadScope(),
        threadId: this.threadId,
        operation: THREAD_CONTEXT_CLEAR_OPERATION,
        operationId: reqId || `context-clear:${record.sequence}`,
        status: "completed",
        message: "Earlier chat is hidden from the active timeline. Durable history and workspace are unchanged.",
      });
      return out;
    }
    // An agent's `room-cli mac switch`: the row the desktop server shows (ADR 20261221-111250).
    if (record.kind === "computer_switched") {
      return [{ type: "system/operation", scope: threadScope(), threadId: this.threadId, operation: record.kind,
        operationId: `cloud-computer:${record.sequence}`, status: "completed", message: text(object(record.data).text) }];
    }
    const data = object(record.data);
    if (record.kind === "command_waiting") {
      this.commandWaiting = data.waiting === true;
      return [];
    }
    const piText = record.kind === "text_delta" && !data.item_id;
    const out: unknown[] =
      piText || record.kind === "receipt" ? [] : this.closePiReply();
    const turnBase = (turnId: string) => ({
      threadId: this.threadId,
      providerThreadId: PROVIDER_THREAD,
      scope: turnScope(turnId),
    });
    if (record.kind === "receipt") {
      const command = text(data.command);
      const requestId = text(data.request_id);
      if (data.state === "accepted" && command === "stop") this.pauseQueue(true);
      if (data.state === "accepted" && command === "resume" && object(data.input).keep_paused !== true) this.pauseQueue(false);
      // Core records Pi's provider separately. The picker and thread list use provider/model.
      const model = text(data.model);
      const provider = object(data.input).harness === "pi" && text(data.provider);
      if (model) this.model = provider ? `${provider}/${model}` : model;
      if (command === "model") this.speed = text(object(data.input).service_tier) || this.speed;
      if (command === "start") {
        const direct = text(object(data.workspace).path);
        if (direct.startsWith("/")) {
          this.workspacePath = direct;
          this.workspaceExact = true;
        } else if (!this.workspacePath && data.input) {
          const ws = workspaceFromStart(object(data.input));
          if (ws) this.workspacePath = ws;
        }
      }
      if (command === "prompt" && data.input && requestId) {
        const input = object(data.input);
        if (!this.workspaceExact) {
          for (const part of promptInput(input)) {
            if (part.type !== "localImage" && part.type !== "localFile") continue;
            const ws = workspaceFromAttachmentPath(text(part.path));
            if (ws) {
              this.workspacePath = ws;
              this.workspaceExact = true;
              break;
            }
          }
        }
        if (!this.prompts.has(requestId))
          this.promptLog.push({
            requestId,
            text: promptText(input),
          });
        this.prompts.set(requestId, input);
      }
      const target = text(object(data.input).target_request_id);
      if (target && !["failed", "unknown"].includes(text(data.state))) {
        if (command === "cancel") this.forget(target);
        const queued = this.waiting.get(target);
        const editedInput = object(data.input);
        const edited = promptText(editedInput);
        if (command === "edit" && queued && queued.text !== edited) {
          this.prompts.set(target, editedInput);
          this.remember(target, {
            ...queued,
            text: edited,
            content: parsePromptInput(editedInput),
          });
        }
      }
      const prompt = this.prompts.get(requestId);
      if (command === "prompt" && prompt) {
        if (
          data.state === "accepted" &&
          !this.started.has(requestId) &&
          !prompt.teleport_handoff
        )
          this.remember(requestId, {
            text: promptText(prompt),
            content: parsePromptInput(prompt),
            at: record.timestamp_ms ?? Date.now(),
            waitUntil: Number(prompt.wait_until) || 0,
          });
        else this.forget(requestId);
      }
      if (
        ["prompt", "auto"].includes(command) &&
        FINISHED.includes(text(data.state)) &&
        this.started.has(requestId)
      ) {
        const state = text(data.state);
        out.push(...this.closePiReply(), {
          ...turnBase(requestId),
          type: "turn/completed",
          status:
            state === "completed"
              ? "completed"
              : state === "interrupted"
                ? "interrupted"
                : "failed",
        });
      }
      if (
        ["failed", "unknown", "unknown_after_restart"].includes(text(data.state)) &&
        text(data.error)
      ) {
        out.push({
          type: "system/error",
          scope: threadScope(),
          threadId: this.threadId,
          message: text(data.error),
        });
      }
      return out;
    }
    if (record.kind === "state") {
      this.state = text(data.state) || this.state;
      this.commandWaiting = false; // Also when Core restarted under a waiting command.
      // The agent's process is gone, and its commands with it: Claude never reports how they ended.
      if (CLOUD_AGENT_GONE_STATES.includes(this.state)) {
        for (const [id, command] of this.commands) out.push(cloudBackgroundCommandEnd(this.commandBase(), id, command, "stopped", record.timestamp_ms));
        this.commands.clear();
      }
      const requestId = text(data.request_id);
      if (this.state === "starting_turn" && requestId) {
        this.turnId = requestId;
        const prompt = this.prompts.get(requestId);
        this.forget(requestId);
        if (prompt && !prompt.teleport_handoff) {
          out.push({
            type: "client/turn/requested",
            scope: threadScope(),
            threadId: this.threadId,
            direction: "outbound",
            requestId: requestNumber(requestId),
            source: "tell",
            initiator: isCloudroomNote(requestId, promptText(prompt)) ? "system" : "user",
            senderThreadId: null,
            input: promptInput(prompt),
            target: { kind: "new-turn" },
            request: { method: "turn/start", params: {} },
            execution: {
              source: "client/turn/requested",
              model: text(prompt.model) || "cloud",
              reasoningLevel: "medium",
              permissionMode: "full",
              serviceTier: "default",
            },
          });
        }
        this.started.add(requestId);
        out.push({ ...turnBase(requestId), type: "turn/started" });
        if (prompt)
          out.push({
            ...turnBase(requestId),
            type: "turn/input/accepted",
            clientRequestId: requestNumber(requestId),
          });
      }
      if (["failed", "process_lost"].includes(this.state)) {
        out.push({
          type: "system/error",
          scope: threadScope(),
          threadId: this.threadId,
          message: text(data.reason) || "Cloudroom execution failed",
        });
      }
      return out;
    }
    const native = object(record.native);
    if (typeof native.method === "string")
      return this.codexFrame(native.method, object(native.params));
    if (data.type === "system" || record.kind === "background_task") {
      const task = cloudBackgroundCommandEvent(record.kind === "background_task" ? data : native, this.commandBase(), (id) => this.commands.get(id) ?? null, record.timestamp_ms);
      if (task) {
        const item = object(task.item);
        if (task.type === "item/backgroundTask/progress") this.commands.set(text(item.id), { description: text(item.description), startedAt: record.timestamp_ms });
        else this.commands.delete(text(item.id));
        out.push(task);
      }
      return out;
    }
    const turnId = text(data.request_id) || this.turnId;
    if (!turnId || !this.started.has(turnId) || !(piText || data.item_id))
      return out;
    const base = turnBase(turnId);
    let id = `${turnId}:${text(data.item_id)}`;
    if (piText) {
      if (this.piReply?.turnId !== turnId) {
        out.push(...this.closePiReply());
        this.piReply = {
          id: `${turnId}:pi:${record.sequence}`,
          turnId,
          text: "",
        };
        out.push({
          ...base,
          type: "item/started",
          item: { type: "agentMessage", id: this.piReply.id, text: "" },
        });
      }
      this.piReply.text += text(data.delta);
      id = this.piReply.id;
    }
    const event =
      cloudDeltaEvent(record.kind, data, base, id) ??
      cloudItemEvent(record.kind, data, base, id);
    if (event) out.push(event);
    return out;
  }

  private commandBase() {
    return { threadId: this.threadId, providerThreadId: PROVIDER_THREAD, scope: threadScope() };
  }

  private codexFrame(method: string, params: Data): unknown[] {
    const turnId = this.turnId;
    if (!turnId || !this.started.has(turnId)) return [];
    const base = {
      threadId: this.threadId,
      providerThreadId: PROVIDER_THREAD,
      scope: turnScope(turnId),
    };
    const itemId = (id: unknown) => `${turnId}:${text(id)}`;
    // Sub-agent rows link to threads the phone doesn't have.
    const native = object(params.item);
    if (["subAgentActivity", "collabAgentToolCall"].includes(text(native.type)))
      return [];
    const event = codexItemEvent(method, params, base, itemId);
    if (event) return [event];
    if (method === "error") {
      return [
        {
          type: "system/error",
          scope: threadScope(),
          threadId: this.threadId,
          message: text(object(params.error).message) || "Codex failed",
        },
      ];
    }
    return [];
  }
}

export type { CompletedTurnDisplay };

export function cloudTimeline(
  feed: CloudThreadEvents,
  threadName: string,
  completedTurnDisplay: CompletedTurnDisplay,
) {
  let clearIndex = -1;
  for (let i = feed.events.length - 1; i >= 0; i--) {
    const event = feed.events[i]!.event;
    if (event.type === "system/operation" && event.operation === THREAD_CONTEXT_CLEAR_OPERATION && event.status === "completed") {
      clearIndex = i;
      break;
    }
  }
  return buildThreadTimelineFromEvents({
    acceptedClientRequestContext: {
      acceptedClientRequestEvents: [],
      rejectedClientRequestEvents: [],
    },
    contextWindowEvents: [],
    events: clearIndex >= 0 ? feed.events.slice(clearIndex) : feed.events,
    options: {
      completedTurnDisplay,
      includeDiagnosticOperations: false,
      includeNestedRows: false,
      isLatestPage: true,
      threadName,
      threadStatus: feed.working ? "active" : "idle",
      turnMessageDetail: "summary",
      workspaceRoot: null,
    },
  });
}

export function cloudTurnDetails(
  feed: CloudThreadEvents,
  threadName: string,
  completedTurnDisplay: CompletedTurnDisplay,
  range: { turnId: string; sourceSeqStart: number; sourceSeqEnd: number },
): TimelineRow[] | null {
  const start = feed.events.reduce(
    (seq, { event, meta }) =>
      event.type === "turn/started" &&
      "turnId" in event.scope &&
      event.scope.turnId === range.turnId
        ? Math.min(seq, meta.seq)
        : seq,
    range.sourceSeqStart,
  );
  const details = buildThreadTimelineTurnDetailsFromEvents({
    events: feed.events,
    options: {
      completedTurnDisplay,
      includeDiagnosticOperations: false,
      sourceSeqStart: start,
      sourceSeqEnd: range.sourceSeqEnd,
      threadName,
      threadStatus: feed.working ? "active" : "idle",
      workspaceRoot: null,
    },
  });
  return details.kind === "missing-match" ? null : details.rows;
}

export interface CloudQueuedPrompt {
  id: string;
  createdAt: number;
  content: readonly PromptInput[];
  initiator?: string;
  senderThreadId?: string | null;
}

function visiblePromptInput(input: readonly PromptInput[]): PromptInput[] {
  const visible = input.filter((part) => part.visibility !== "agent-only");
  return visible.some(
    (part) => part.type !== "text" || part.text.trim().length > 0,
  )
    ? visible
    : [];
}

export function cloudPromptHistory(
  feed: CloudThreadEvents,
  queued: readonly CloudQueuedPrompt[],
  limit = PROMPT_HISTORY_ENTRY_LIMIT,
): PromptHistoryEntry[] {
  if (limit <= 0) return [];
  const queuedEntries: PromptHistoryEntry[] = [];
  for (const item of queued) {
    if ((item.initiator ?? "user") !== "user" || item.senderThreadId) continue;
    const input = visiblePromptInput(item.content);
    if (input.length === 0) continue;
    queuedEntries.push({
      id: `queued-message:${item.id}`,
      createdAt: item.createdAt,
      input,
    });
  }
  queuedEntries.sort((left, right) =>
    left.createdAt !== right.createdAt
      ? right.createdAt - left.createdAt
      : right.id.localeCompare(left.id),
  );

  const acceptedEntries: PromptHistoryEntry[] = [];
  for (let index = feed.events.length - 1; index >= 0; index--) {
    const { event, meta } = feed.events[index]!;
    if (
      event.type !== "client/turn/requested" ||
      event.initiator !== "user" ||
      event.senderThreadId ||
      event.retryOfRequestId
    ) {
      continue;
    }
    const input = visiblePromptInput(event.input);
    if (input.length === 0) continue;
    acceptedEntries.push({
      id: `cloud-event:${meta.seq}`,
      createdAt: meta.createdAt,
      input,
    });
  }

  return takeVisiblePromptHistoryEntries({
    entries: [...queuedEntries, ...acceptedEntries],
    limit,
  });
}
