import {
  isRecord,
  type DeltaItemShape,
  type ThreadDelta,
  type ThreadEventItemStatus,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { subAgentPresentation } from "./presentation.js";
import type { CodexSubAgentActivityItem } from "./schemas.js";

const DELEGATION_TOOL_NAMES = new Set(["spawnAgent", "resumeAgent"]);

export interface SubAgentActivityEvent {
  readonly item: CodexSubAgentActivityItem;
  readonly providerThreadId: string;
  readonly turnId: string;
}

type InteractionKind = "followup" | "message";

interface PendingTurnLink {
  readonly callId: string;
  readonly parentTurnId: string;
}

interface TrackedSubAgent {
  readonly agentPath: string;
  readonly agentThreadId: string;
  readonly callId: string;
  readonly parentProviderThreadId: string;
  readonly parentTurnId: string;
  parentToolCallId?: string;
  pendingFollowups: number;
  terminal: boolean;
}

interface ProcessedInteractionOwner {
  readonly parentProviderThreadId: string;
  readonly agentThreadId: string;
}

interface DelegationToolSummary {
  readonly callId: string;
  readonly receiverThreadIds: string[];
  readonly senderThreadId?: string;
}

function readParentRef(delta: ThreadDelta): string | undefined {
  switch (delta.kind) {
    case "turn.open":
    case "unhandled":
      return delta.parentRef;
    case "item.open":
    case "item.close":
    case "item.progress":
    case "item.textDelta":
    case "item.outputDelta":
      return delta.key.parentRef;
    default:
      return undefined;
  }
}

function applyParentRef(delta: ThreadDelta, parentRef: string): ThreadDelta {
  if (readParentRef(delta) !== undefined) return delta;
  switch (delta.kind) {
    case "turn.open":
    case "unhandled":
      return { ...delta, parentRef };
    case "item.open":
    case "item.close":
    case "item.progress":
    case "item.textDelta":
    case "item.outputDelta":
      return { ...delta, key: { ...delta.key, parentRef } };
    default:
      return delta;
  }
}

function extractDelegationCall(
  delta: ThreadDelta,
): DelegationToolSummary | null {
  if (
    (delta.kind !== "item.open" && delta.kind !== "item.close") ||
    delta.key.providerItemId === undefined
  ) {
    return null;
  }
  if (delta.item.type === "delegation") {
    return {
      callId: delta.key.providerItemId,
      receiverThreadIds: [delta.item.childRef],
    };
  }
  if (
    delta.item.type !== "tool" ||
    !DELEGATION_TOOL_NAMES.has(delta.item.tool)
  ) {
    return null;
  }
  const rawArgs = isRecord(delta.item.args) ? delta.item.args : null;
  const receiverThreadIds = Array.isArray(rawArgs?.receiverThreadIds)
    ? rawArgs.receiverThreadIds.filter(
        (v): v is string => typeof v === "string" && v.length > 0,
      )
    : [];
  const senderThreadId =
    typeof rawArgs?.senderThreadId === "string" &&
    rawArgs.senderThreadId.length > 0
      ? rawArgs.senderThreadId
      : undefined;

  return {
    callId: delta.key.providerItemId,
    receiverThreadIds,
    senderThreadId,
  };
}

function delegationItemShape(agent: TrackedSubAgent): DeltaItemShape {
  return {
    type: "delegation",
    childRef: agent.agentThreadId,
    label: agent.agentPath,
    background: false,
  };
}

function buildSubAgentOpen(agent: TrackedSubAgent): ThreadDelta {
  return {
    kind: "item.open",
    key: {
      providerItemId: agent.callId,
      ...(agent.parentToolCallId ? { parentRef: agent.parentToolCallId } : {}),
    },
    item: delegationItemShape(agent),
    presentation: subAgentPresentation(agent.agentPath),
    providerTurnId: agent.parentTurnId,
  };
}

function buildSubAgentClose(
  agent: TrackedSubAgent,
  status: Exclude<ThreadEventItemStatus, "pending">,
): ThreadDelta {
  return {
    kind: "item.close",
    key: {
      providerItemId: agent.callId,
      ...(agent.parentToolCallId ? { parentRef: agent.parentToolCallId } : {}),
    },
    status,
    item: delegationItemShape(agent),
    presentation: subAgentPresentation(agent.agentPath),
    providerTurnId: agent.parentTurnId,
  };
}

export class CodexDelegationTracker {
  private readonly parentCallByChildThread = new Map<string, string>();
  private readonly parentCallByTurn = new Map<string, string>();
  private readonly pendingTurnLinksByThread = new Map<
    string,
    PendingTurnLink[]
  >();
  private readonly pendingLinkThreadByCall = new Map<string, string>();
  // Scoped with owner thread IDs so clearThread prunes processed interaction IDs cleanly.
  private readonly processedInteractions = new Map<
    string,
    ProcessedInteractionOwner
  >();
  private readonly interactionKindByThread = new Map<
    string,
    Map<string, InteractionKind>
  >();
  private readonly unclassifiedByThread = new Map<
    string,
    SubAgentActivityEvent[]
  >();
  private readonly subAgentsByCallId = new Map<string, TrackedSubAgent>();
  private readonly callIdByAgentThread = new Map<string, string>();

  private readonly hasPendingNativeTurnStart: (
    providerThreadId: string,
  ) => boolean;

  constructor(
    hasPendingNativeTurnStart: (providerThreadId: string) => boolean,
  ) {
    this.hasPendingNativeTurnStart = hasPendingNativeTurnStart;
  }

  ownsThread(threadId: string): boolean {
    return (
      this.callIdByAgentThread.has(threadId) ||
      this.parentCallByChildThread.has(threadId)
    );
  }

  /** Subagent threads and their open turns. A later call to a subagent replaces its thread's parent call. */
  listActiveThreads(): { threadId: string; turnIds: string[] }[] {
    return [...this.parentCallByChildThread].map(([threadId, callId]) => {
      const callIds = [callId, this.callIdByAgentThread.get(threadId)];
      const turns = [...this.parentCallByTurn].filter(([, id]) =>
        callIds.includes(id),
      );
      return { threadId, turnIds: turns.map(([turnId]) => turnId) };
    });
  }

  clearThread(providerThreadId: string): ThreadDelta[] {
    this.interactionKindByThread.delete(providerThreadId);
    this.unclassifiedByThread.delete(providerThreadId);
    this.parentCallByChildThread.delete(providerThreadId);
    this.pendingTurnLinksByThread.delete(providerThreadId);

    for (const [interactionId, owner] of this.processedInteractions) {
      if (
        owner.parentProviderThreadId === providerThreadId ||
        owner.agentThreadId === providerThreadId
      ) {
        this.processedInteractions.delete(interactionId);
      }
    }

    const closeDeltas: ThreadDelta[] = [];
    for (const [callId, agent] of this.subAgentsByCallId) {
      if (
        agent.parentProviderThreadId !== providerThreadId &&
        agent.agentThreadId !== providerThreadId
      ) {
        continue;
      }
      if (this.isOpen(agent)) {
        closeDeltas.push(buildSubAgentClose(agent, "failed"));
      }
      agent.terminal = true;
      agent.pendingFollowups = 0;
      this.clearAgentLinks(agent);
      if (this.callIdByAgentThread.get(agent.agentThreadId) === agent.callId) {
        this.callIdByAgentThread.delete(agent.agentThreadId);
      }
      this.subAgentsByCallId.delete(callId);
    }

    return closeDeltas;
  }

  handleInteractionFunctionCall(
    providerThreadId: string,
    toolName: "followup_task" | "send_message",
    callId: string,
  ): ThreadDelta[] {
    const deferred = this.popUnclassified({ callId, providerThreadId });
    if (deferred) {
      return toolName === "followup_task"
        ? this.materializeFollowup(deferred)
        : [];
    }

    if (!this.processedInteractions.has(callId)) {
      let threadKinds = this.interactionKindByThread.get(providerThreadId);
      if (!threadKinds) {
        threadKinds = new Map();
        this.interactionKindByThread.set(providerThreadId, threadKinds);
      }
      threadKinds.set(
        callId,
        toolName === "followup_task" ? "followup" : "message",
      );
    }
    return [];
  }

  handleSubAgentActivity(activity: SubAgentActivityEvent): ThreadDelta[] {
    switch (activity.item.kind) {
      case "completed":
        return [];

      case "started":
        if (this.subAgentsByCallId.has(activity.item.id)) return [];
        return this.startSubAgent(activity);

      case "interacted":
        return this.handleSubAgentInteraction(activity);

      case "interrupted": {
        const agent = this.lookupAgentByThread(activity.item.agentThreadId);
        if (!agent) return [];
        const closed = this.finishSubAgent(agent, "interrupted");
        return closed ? [closed] : [];
      }
    }
  }

  linkAndMaterialize(
    deltas: readonly ThreadDelta[],
    providerThreadId: string | undefined,
  ): ThreadDelta[] {
    if (!providerThreadId) return [...deltas];

    const out: ThreadDelta[] = [];
    for (const delta of deltas) {
      if (
        delta.kind === "turn.open" &&
        delta.providerTurnId !== undefined &&
        !this.hasPendingNativeTurnStart(providerThreadId) &&
        !this.hasConsumablePendingLink(providerThreadId, delta.providerTurnId)
      ) {
        const pending = this.popUnclassified({
          providerThreadId,
          startedTurnId: delta.providerTurnId,
        });
        if (pending) {
          out.push(...this.materializeFollowup(pending));
        }
      }

      const linked = this.attachParentLink(delta, providerThreadId);
      this.observeDelegationCall(linked, providerThreadId);
      out.push(linked);

      if (
        delta.kind === "turn.boundary" &&
        delta.providerTurnId !== undefined
      ) {
        this.dropUnclassifiedForTurn(providerThreadId, delta.providerTurnId);
      }
    }
    return out;
  }

  completeSubAgentsForTurnBoundaries(
    deltas: readonly ThreadDelta[],
  ): ThreadDelta[] {
    const out: ThreadDelta[] = [];
    for (const delta of deltas) {
      out.push(delta);
      if (
        delta.kind !== "turn.boundary" ||
        delta.providerTurnId === undefined
      ) {
        continue;
      }
      const callId = this.parentCallByTurn.get(delta.providerTurnId);
      const agent = callId ? this.subAgentsByCallId.get(callId) : undefined;
      if (!agent) continue;

      const closed = this.finishSubAgent(agent, delta.status);
      if (closed) out.push(closed);
    }
    return out;
  }

  private handleSubAgentInteraction(
    activity: SubAgentActivityEvent,
  ): ThreadDelta[] {
    const id = activity.item.id;
    if (this.processedInteractions.has(id)) return [];

    this.processedInteractions.set(id, {
      parentProviderThreadId: activity.providerThreadId,
      agentThreadId: activity.item.agentThreadId,
    });

    const kind = this.takeInteractionKind(activity.providerThreadId, id);
    if (kind === "message") return [];

    const existing = this.lookupAgentByThread(activity.item.agentThreadId);
    if (existing && !existing.terminal) return [];

    if (kind === "followup") return this.materializeFollowup(activity);

    const list = this.unclassifiedByThread.get(activity.providerThreadId) ?? [];
    list.push(activity);
    this.unclassifiedByThread.set(activity.providerThreadId, list);
    return [];
  }

  private startSubAgent(activity: SubAgentActivityEvent): ThreadDelta[] {
    const agent: TrackedSubAgent = {
      agentPath: activity.item.agentPath,
      agentThreadId: activity.item.agentThreadId,
      callId: activity.item.id,
      parentProviderThreadId: activity.providerThreadId,
      parentTurnId: activity.turnId,
      pendingFollowups: 0,
      terminal: false,
    };

    this.subAgentsByCallId.set(agent.callId, agent);
    this.callIdByAgentThread.set(agent.agentThreadId, agent.callId);

    const linked = this.attachParentLink(
      buildSubAgentOpen(agent),
      activity.providerThreadId,
    );
    this.observeDelegationCall(linked, activity.providerThreadId);

    if (linked.kind === "item.open") {
      agent.parentToolCallId = linked.key.parentRef;
    }

    this.enqueuePendingLink(
      agent.parentProviderThreadId,
      agent.callId,
      agent.parentTurnId,
    );
    return [linked];
  }

  private materializeFollowup(activity: SubAgentActivityEvent): ThreadDelta[] {
    const existing = this.lookupAgentByThread(activity.item.agentThreadId);
    if (!existing) return this.startSubAgent(activity);
    if (!existing.terminal) return [];

    const wasOpen = this.isOpen(existing);
    existing.pendingFollowups += 1;
    this.rearmAgent(existing);
    return wasOpen ? [] : [buildSubAgentOpen(existing)];
  }

  private finishSubAgent(
    agent: TrackedSubAgent,
    status: Exclude<ThreadEventItemStatus, "pending">,
  ): ThreadDelta | null {
    const wasOpen = this.isOpen(agent);
    const alreadyTerminal = agent.terminal;
    agent.terminal = true;
    this.clearAgentLinks(agent);

    if (alreadyTerminal && agent.pendingFollowups > 0) {
      agent.pendingFollowups -= 1;
    }
    if (agent.pendingFollowups > 0) {
      this.rearmAgent(agent);
    }
    if (!wasOpen || this.isOpen(agent)) return null;
    return buildSubAgentClose(agent, status);
  }

  private isOpen(agent: TrackedSubAgent): boolean {
    return !agent.terminal || agent.pendingFollowups > 0;
  }

  private lookupAgentByThread(
    agentThreadId: string,
  ): TrackedSubAgent | undefined {
    const callId = this.callIdByAgentThread.get(agentThreadId);
    return callId ? this.subAgentsByCallId.get(callId) : undefined;
  }

  private rearmAgent(agent: TrackedSubAgent): void {
    this.callIdByAgentThread.set(agent.agentThreadId, agent.callId);
    if (agent.agentThreadId !== agent.parentProviderThreadId) {
      this.parentCallByChildThread.set(agent.agentThreadId, agent.callId);
    }
    this.enqueuePendingLink(
      agent.parentProviderThreadId,
      agent.callId,
      agent.parentTurnId,
    );
  }

  private clearAgentLinks(agent: TrackedSubAgent): void {
    this.removePendingLink(agent.callId);
    if (
      this.parentCallByChildThread.get(agent.agentThreadId) === agent.callId
    ) {
      this.parentCallByChildThread.delete(agent.agentThreadId);
    }
    for (const [turnId, callId] of this.parentCallByTurn) {
      if (callId === agent.callId) this.parentCallByTurn.delete(turnId);
    }
  }

  private enqueuePendingLink(
    providerThreadId: string | undefined,
    callId: string,
    parentTurnId: string | undefined,
  ): void {
    if (
      !providerThreadId ||
      !parentTurnId ||
      this.pendingLinkThreadByCall.has(callId)
    ) {
      return;
    }
    const queue = this.pendingTurnLinksByThread.get(providerThreadId) ?? [];
    queue.push({ callId, parentTurnId });
    this.pendingTurnLinksByThread.set(providerThreadId, queue);
    this.pendingLinkThreadByCall.set(callId, providerThreadId);
  }

  private removePendingLink(callId: string): void {
    const threadId = this.pendingLinkThreadByCall.get(callId);
    if (!threadId) return;
    this.pendingLinkThreadByCall.delete(callId);

    const queue = this.pendingTurnLinksByThread.get(threadId);
    if (!queue) return;
    const filtered = queue.filter((entry) => entry.callId !== callId);
    if (filtered.length === 0) {
      this.pendingTurnLinksByThread.delete(threadId);
    } else if (filtered.length !== queue.length) {
      this.pendingTurnLinksByThread.set(threadId, filtered);
    }
  }

  private hasConsumablePendingLink(
    providerThreadId: string,
    turnId: string,
  ): boolean {
    const queue = this.pendingTurnLinksByThread.get(providerThreadId);
    return queue ? queue.some((entry) => entry.parentTurnId !== turnId) : false;
  }

  private consumePendingLink(
    providerThreadId: string | undefined,
    turnId: string,
  ): string | undefined {
    if (!providerThreadId) return undefined;
    const existing = this.parentCallByTurn.get(turnId);
    if (existing !== undefined) return existing;

    const queue = this.pendingTurnLinksByThread.get(providerThreadId);
    if (!queue || queue.length === 0) return undefined;

    while (queue.length > 0) {
      const next = queue.shift();
      if (!next || next.parentTurnId === turnId) continue;
      if (queue.length === 0) {
        this.pendingTurnLinksByThread.delete(providerThreadId);
      }
      this.parentCallByTurn.set(turnId, next.callId);
      return next.callId;
    }

    this.pendingTurnLinksByThread.delete(providerThreadId);
    return undefined;
  }

  private attachParentLink(
    delta: ThreadDelta,
    providerThreadId: string | undefined,
  ): ThreadDelta {
    const turnId = "providerTurnId" in delta ? delta.providerTurnId : undefined;
    let parentCallId =
      readParentRef(delta) ??
      (turnId !== undefined ? this.parentCallByTurn.get(turnId) : undefined);

    if (
      !parentCallId &&
      delta.kind === "turn.open" &&
      delta.providerTurnId !== undefined
    ) {
      const mapped = providerThreadId
        ? this.parentCallByChildThread.get(providerThreadId)
        : undefined;
      if (mapped) {
        parentCallId = mapped;
        this.removePendingLink(mapped);
      } else if (
        !providerThreadId ||
        !this.hasPendingNativeTurnStart(providerThreadId)
      ) {
        parentCallId = this.consumePendingLink(
          providerThreadId,
          delta.providerTurnId,
        );
      }
    }

    if (!parentCallId && providerThreadId) {
      parentCallId = this.parentCallByChildThread.get(providerThreadId);
    }

    if (
      delta.kind === "turn.open" &&
      delta.providerTurnId !== undefined &&
      parentCallId
    ) {
      this.parentCallByTurn.set(delta.providerTurnId, parentCallId);
    }

    return parentCallId ? applyParentRef(delta, parentCallId) : delta;
  }

  private observeDelegationCall(
    delta: ThreadDelta,
    providerThreadId: string | undefined,
  ): void {
    const call = extractDelegationCall(delta);
    if (!call) return;
    const parentTurnId =
      "providerTurnId" in delta ? delta.providerTurnId : undefined;

    if (call.receiverThreadIds.length === 0) {
      this.enqueuePendingLink(providerThreadId, call.callId, parentTurnId);
      return;
    }

    for (const receiverId of call.receiverThreadIds) {
      if (
        receiverId === providerThreadId ||
        receiverId === call.senderThreadId
      ) {
        this.enqueuePendingLink(providerThreadId, call.callId, parentTurnId);
      } else {
        this.parentCallByChildThread.set(receiverId, call.callId);
      }
    }
  }

  private takeInteractionKind(
    providerThreadId: string,
    callId: string,
  ): InteractionKind | undefined {
    const map = this.interactionKindByThread.get(providerThreadId);
    if (!map) return undefined;
    const kind = map.get(callId);
    if (!kind) return undefined;
    map.delete(callId);
    if (map.size === 0) this.interactionKindByThread.delete(providerThreadId);
    return kind;
  }

  private popUnclassified(args: {
    callId?: string;
    providerThreadId: string;
    startedTurnId?: string;
  }): SubAgentActivityEvent | undefined {
    let bucketKey = args.providerThreadId;
    let list = this.unclassifiedByThread.get(bucketKey);

    if (!list && args.callId === undefined) {
      for (const [candidateKey, items] of this.unclassifiedByThread) {
        if (
          items.some(
            (entry) => entry.item.agentThreadId === args.providerThreadId,
          )
        ) {
          bucketKey = candidateKey;
          list = items;
          break;
        }
      }
    }
    if (!list) return undefined;

    let matchIndex = -1;
    if (args.callId !== undefined) {
      matchIndex = list.findIndex((entry) => entry.item.id === args.callId);
    } else {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const entry = list[i];
        if (
          entry &&
          entry.turnId !== args.startedTurnId &&
          (bucketKey === args.providerThreadId ||
            entry.item.agentThreadId === args.providerThreadId)
        ) {
          matchIndex = i;
          break;
        }
      }
    }

    if (matchIndex === -1) return undefined;
    const [removed] = list.splice(matchIndex, 1);
    if (list.length === 0) this.unclassifiedByThread.delete(bucketKey);
    return removed;
  }

  private dropUnclassifiedForTurn(
    providerThreadId: string,
    turnId: string,
  ): void {
    const list = this.unclassifiedByThread.get(providerThreadId);
    if (!list) return;
    const kept = list.filter((entry) => entry.turnId !== turnId);
    if (kept.length === 0) {
      this.unclassifiedByThread.delete(providerThreadId);
    } else if (kept.length !== list.length) {
      this.unclassifiedByThread.set(providerThreadId, kept);
    }
  }
}
