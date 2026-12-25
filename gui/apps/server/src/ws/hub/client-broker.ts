import {
  realtimeSubscriptionTargetKey,
  type EnvironmentChangeKind,
  type HostChangeKind,
  type ProjectChangeKind,
  type RealtimeSubscriptionTarget,
  type SystemChangeKind,
  type ThreadChangeKind,
  type ThreadChangeMetadata,
} from "@cloudroom/domain";
import {
  pluginSignalSchema,
  serverMessageSchema,
  threadOpenSignalSchema,
  threadPaneActionSignalSchema,
  type ThreadOpenFile,
  type ThreadOpenSplit,
  type ThreadPaneAction,
} from "@cloudroom/server-contract";
import { emitPluginThreadEvents } from "../../services/plugins/plugin-thread-events.js";
import {
  classifyThreadListDelivery,
  ThreadListThrottle,
} from "./list-coalescer.js";
import type {
  ChangedMessageListener,
  HubSocket,
  ServerChangedMessage,
} from "./types.js";

type ThreadChangedFrame = Extract<ServerChangedMessage, { entity: "thread" }>;

interface WaiterRecord {
  resolve: (notified: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

const THREAD_LIST_TOPIC = realtimeSubscriptionTargetKey({
  kind: "thread-list",
});

function threadDetailTopic(threadId: string): string {
  return realtimeSubscriptionTargetKey({ kind: "thread-detail", threadId });
}

function topicsForChange(message: ServerChangedMessage): readonly string[] {
  switch (message.entity) {
    case "thread":
      return [THREAD_LIST_TOPIC, threadDetailTopic(message.id)];
    case "project":
      return [
        realtimeSubscriptionTargetKey({ kind: "project-list" }),
        realtimeSubscriptionTargetKey({
          kind: "project-detail",
          projectId: message.id,
        }),
      ];
    case "environment":
      return [
        realtimeSubscriptionTargetKey({ kind: "environment-list" }),
        realtimeSubscriptionTargetKey({
          kind: "environment-detail",
          environmentId: message.id,
        }),
      ];
    case "host":
      return [
        realtimeSubscriptionTargetKey({ kind: "host-list" }),
        realtimeSubscriptionTargetKey({
          kind: "host-detail",
          hostId: message.id,
        }),
      ];
    case "system":
      return [realtimeSubscriptionTargetKey({ kind: "system" })];
  }
}

function serializeChangeFrame(message: ServerChangedMessage): string | null {
  const checked = serverMessageSchema.safeParse(message);
  if (!checked.success) {
    console.error("Skipping invalid realtime broadcast", checked.error);
    return null;
  }
  return JSON.stringify(checked.data);
}

export class ClientNotificationBroker {
  private readonly socketTopics = new Map<HubSocket, Set<string>>();
  private readonly topicSubscribers = new Map<string, Set<HubSocket>>();
  private readonly changeListeners = new Set<ChangedMessageListener>();
  private readonly watchStartedListeners = new Set<
    (threadId: string) => void
  >();
  private readonly threadChangeListeners = new Set<
    (threadId: string, changes: ThreadChangeKind[]) => void
  >();
  private readonly waitersByThread = new Map<string, Set<WaiterRecord>>();
  private readonly listThrottle = new ThreadListThrottle();

  attachClient(socket: HubSocket): void {
    if (!this.socketTopics.has(socket)) {
      this.socketTopics.set(socket, new Set());
    }
  }

  detachClient(socket: HubSocket): void {
    const subscribed = this.socketTopics.get(socket);
    if (!subscribed) return;
    this.socketTopics.delete(socket);
    for (const topic of subscribed) {
      this.dropSubscriber(topic, socket);
    }
  }

  subscribe(socket: HubSocket, target: RealtimeSubscriptionTarget): void {
    this.attachClient(socket);
    const topic = realtimeSubscriptionTargetKey(target);
    this.socketTopics.get(socket)?.add(topic);

    const existing = this.topicSubscribers.get(topic);
    const firstWatcher = existing === undefined;
    const members = existing ?? new Set<HubSocket>();
    if (!existing) {
      this.topicSubscribers.set(topic, members);
    }
    members.add(socket);

    if (firstWatcher && target.kind === "thread-detail") {
      for (const listener of this.watchStartedListeners) {
        listener(target.threadId);
      }
    }
  }

  unsubscribe(socket: HubSocket, target: RealtimeSubscriptionTarget): void {
    const topic = realtimeSubscriptionTargetKey(target);
    this.socketTopics.get(socket)?.delete(topic);
    this.dropSubscriber(topic, socket);
  }

  /** Whether a thread is open on a screen here, so its Cloud stream runs (#237). */
  isThreadWatched(threadId: string): boolean {
    return this.topicSubscribers.has(threadDetailTopic(threadId));
  }

  addChangedMessageListener(listener: ChangedMessageListener): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  addThreadWatchedListener(listener: (threadId: string) => void): () => void {
    this.watchStartedListeners.add(listener);
    return () => this.watchStartedListeners.delete(listener);
  }

  addThreadChangedListener(
    listener: (threadId: string, changes: ThreadChangeKind[]) => void,
  ): () => void {
    this.threadChangeListeners.add(listener);
    return () => this.threadChangeListeners.delete(listener);
  }

  awaitThreadEvent(
    threadId: string,
    timeoutMs: number,
  ): { promise: Promise<boolean>; cancel: () => void } {
    let record: WaiterRecord | null = null;
    const promise = new Promise<boolean>((resolve) => {
      const waiter: WaiterRecord = {
        resolve,
        timer: setTimeout(() => {
          this.removeWaiter(threadId, waiter);
          resolve(false);
        }, timeoutMs),
      };
      record = waiter;
      const bucket = this.waitersByThread.get(threadId) ?? new Set();
      this.waitersByThread.set(threadId, bucket);
      bucket.add(waiter);
    });
    return {
      promise,
      cancel: () => {
        if (record) this.removeWaiter(threadId, record);
      },
    };
  }

  notifyThread(
    threadId: string,
    changes: ThreadChangeKind[],
    metadata?: ThreadChangeMetadata,
  ): void {
    if (
      changes.includes("events-appended") ||
      changes.includes("execution-options-changed")
    ) {
      emitPluginThreadEvents(threadId);
    }
    for (const listener of this.threadChangeListeners) {
      listener(threadId, changes);
    }

    const message: ThreadChangedFrame = {
      changes,
      entity: "thread",
      id: threadId,
      type: "changed",
      ...(metadata ? { metadata } : {}),
    };
    if (classifyThreadListDelivery(changes, metadata) === "immediate") {
      this.broadcastChange(message);
    } else {
      this.broadcastCoalescedThreadChange(threadId, message);
    }
    this.wakeThreadWaiters(threadId);
  }

  notifyProject(projectId: string, changes: ProjectChangeKind[]): void {
    this.broadcastChange({
      changes,
      entity: "project",
      id: projectId,
      type: "changed",
    });
  }

  notifyEnvironment(
    environmentId: string,
    changes: EnvironmentChangeKind[],
  ): void {
    this.broadcastChange({
      changes,
      entity: "environment",
      id: environmentId,
      type: "changed",
    });
  }

  notifyHost(hostId: string, changes: HostChangeKind[]): void {
    this.broadcastChange({
      changes,
      entity: "host",
      id: hostId,
      type: "changed",
    });
  }

  notifySystem(changes: SystemChangeKind[]): void {
    this.broadcastChange({ changes, entity: "system", type: "changed" });
  }

  broadcastThreadOpen(
    thread: { projectId: string; threadId: string },
    request: { split: ThreadOpenSplit; file: ThreadOpenFile | null },
  ): number {
    const wire = JSON.stringify(
      threadOpenSignalSchema.parse({
        file: request.file,
        projectId: thread.projectId,
        split: request.split,
        threadId: thread.threadId,
        type: "thread-open",
      }),
    );
    return this.sendToAllClients(wire);
  }

  broadcastThreadPaneAction(
    thread: { projectId: string; threadId: string },
    action: ThreadPaneAction,
  ): number {
    const wire = JSON.stringify(
      threadPaneActionSignalSchema.parse({
        action,
        projectId: thread.projectId,
        threadId: thread.threadId,
        type: "thread-pane-action",
      }),
    );
    return this.sendToAllClients(wire);
  }

  broadcastPluginSignal(
    pluginId: string,
    channel: string,
    payload: unknown,
  ): number {
    const wire = JSON.stringify(
      pluginSignalSchema.parse({
        channel,
        payload,
        pluginId,
        type: "plugin-signal",
      }),
    );
    return this.sendToAllClients(wire);
  }

  private dropSubscriber(topic: string, socket: HubSocket): void {
    const members = this.topicSubscribers.get(topic);
    if (!members) return;
    members.delete(socket);
    if (members.size === 0) {
      this.topicSubscribers.delete(topic);
    }
  }

  private removeWaiter(threadId: string, waiter: WaiterRecord): void {
    const bucket = this.waitersByThread.get(threadId);
    if (!bucket) return;
    clearTimeout(waiter.timer);
    bucket.delete(waiter);
    if (bucket.size === 0) {
      this.waitersByThread.delete(threadId);
    }
  }

  private wakeThreadWaiters(threadId: string): void {
    const waiters = this.waitersByThread.get(threadId);
    if (!waiters) return;
    this.waitersByThread.delete(threadId);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(true);
    }
  }

  private broadcastChange(message: ServerChangedMessage): void {
    const wire = serializeChangeFrame(message);
    if (wire === null) return;
    const targets = new Set<HubSocket>();
    for (const topic of topicsForChange(message)) {
      const members = this.topicSubscribers.get(topic);
      if (members) {
        for (const socket of members) {
          targets.add(socket);
        }
      }
    }
    for (const socket of targets) {
      socket.send(wire);
    }
    for (const listener of this.changeListeners) {
      listener(message);
    }
  }

  private broadcastCoalescedThreadChange(
    threadId: string,
    message: ThreadChangedFrame,
  ): void {
    const wire = serializeChangeFrame(message);
    if (wire === null) return;

    const detailSockets = this.topicSubscribers.get(
      threadDetailTopic(threadId),
    );
    if (detailSockets) {
      for (const socket of detailSockets) {
        socket.send(wire);
      }
    }
    for (const listener of this.changeListeners) {
      listener(message);
    }

    this.listThrottle.enqueue({
      eventTypes: message.metadata?.eventTypes ?? [],
      onFlushTrailing: (batchedTypes) => {
        const trailingWire = serializeChangeFrame({
          changes: ["events-appended"],
          entity: "thread",
          id: threadId,
          type: "changed",
          ...(batchedTypes.length > 0
            ? { metadata: { eventTypes: batchedTypes } }
            : {}),
        });
        if (trailingWire !== null) {
          this.deliverToListOnlyWatchers(threadId, trailingWire);
        }
      },
      onSendImmediate: () => this.deliverToListOnlyWatchers(threadId, wire),
      threadId,
    });
  }

  private deliverToListOnlyWatchers(threadId: string, wire: string): void {
    const listSockets = this.topicSubscribers.get(THREAD_LIST_TOPIC);
    if (!listSockets) return;
    const detailKey = threadDetailTopic(threadId);
    for (const socket of listSockets) {
      if (!this.socketTopics.get(socket)?.has(detailKey)) {
        socket.send(wire);
      }
    }
  }

  private sendToAllClients(wire: string): number {
    let sent = 0;
    for (const socket of this.socketTopics.keys()) {
      socket.send(wire);
      sent += 1;
    }
    return sent;
  }
}
