import type { DbNotifier } from "@cloudroom/db";
import type {
  EnvironmentChangeKind,
  HostChangeKind,
  ProjectChangeKind,
  RealtimeSubscriptionTarget,
  SystemChangeKind,
  ThreadChangeKind,
  ThreadChangeMetadata,
} from "@cloudroom/domain";
import type {
  HostDaemonOnlineRpcRequestMessage,
  HostDaemonOnlineRpcResponseMessage,
  HostDaemonServerWsMessage,
  HostDaemonSessionCloseReason,
  HostPlatform,
} from "@cloudroom/host-daemon-contract";
import type {
  TerminalServerMessage,
  ThreadOpenFile,
  ThreadOpenSplit,
  ThreadPaneAction,
} from "@cloudroom/server-contract";
import { ClientNotificationBroker } from "./hub/client-broker.js";
import { DaemonSessionRegistry } from "./hub/daemon-registry.js";
import { HostRpcBroker } from "./hub/host-rpc-broker.js";
import { TerminalClientBroker } from "./hub/terminal-broker.js";
import {
  HostOnlineRpcCancelledError,
  HostOnlineRpcTimeoutError,
  HostOnlineRpcUnavailableError,
  type ChangedMessageListener,
  type DaemonHeartbeatState,
  type HostDisconnectDeadlineKind,
  type HostOnlineRpcResponseDisposition,
  type HubSocket,
  type RecordHostOnlineRpcResponseArgs,
  type ServerChangedMessage,
} from "./hub/types.js";

export {
  HostOnlineRpcCancelledError,
  HostOnlineRpcTimeoutError,
  HostOnlineRpcUnavailableError,
  type ServerChangedMessage,
};

export class NotificationHub implements DbNotifier {
  private readonly clients = new ClientNotificationBroker();
  private readonly terminals = new TerminalClientBroker();
  private readonly daemons: DaemonSessionRegistry;
  private readonly hostRpcs: HostRpcBroker;

  constructor() {
    this.daemons = new DaemonSessionRegistry({
      onHostConnected: (hostId) => {
        this.clients.notifyHost(hostId, ["host-connected"]);
      },
      onSessionUnregistered: (sessionId) => {
        this.hostRpcs.failSessionRequests(sessionId);
      },
    });
    this.hostRpcs = new HostRpcBroker(this.daemons);
  }

  registerClient(socket: HubSocket): void {
    this.clients.attachClient(socket);
  }

  unregisterClient(socket: HubSocket): void {
    this.terminals.detachAllForSocket(socket);
    this.clients.detachClient(socket);
  }

  onChangedMessage(listener: ChangedMessageListener): () => void {
    return this.clients.addChangedMessageListener(listener);
  }

  onThreadWatched(listener: (threadId: string) => void): () => void {
    return this.clients.addThreadWatchedListener(listener);
  }

  /** Server-side services hear thread changes too. Returns the unsubscribe function. */
  onThreadChanged(
    listener: (threadId: string, changes: ThreadChangeKind[]) => void,
  ): () => void {
    return this.clients.addThreadChangedListener(listener);
  }

  subscribe(socket: HubSocket, target: RealtimeSubscriptionTarget): void {
    this.clients.subscribe(socket, target);
  }

  unsubscribe(socket: HubSocket, target: RealtimeSubscriptionTarget): void {
    this.clients.unsubscribe(socket, target);
  }

  /** Whether a thread is open on a screen here, so its Cloud stream runs (#237). */
  watching(threadId: string): boolean {
    return this.clients.isThreadWatched(threadId);
  }

  registerTerminalClient(terminalId: string, socket: HubSocket): void {
    this.terminals.attachClient(terminalId, socket);
  }

  claimTerminalResizeOwnership(terminalId: string, socket: HubSocket): void {
    this.terminals.claimResizeOwnership(terminalId, socket);
  }

  isTerminalResizeOwner(terminalId: string, socket: HubSocket): boolean {
    return this.terminals.isResizeOwner(terminalId, socket);
  }

  unregisterTerminalClient(terminalId: string, socket: HubSocket): void {
    this.terminals.detachClient(terminalId, socket);
  }

  unregisterTerminalClientSocket(socket: HubSocket): void {
    this.terminals.detachAllForSocket(socket);
  }

  sendTerminalSocketMessage(
    socket: HubSocket,
    message: TerminalServerMessage,
  ): void {
    this.terminals.sendToSocket(socket, message);
  }

  sendTerminalClientMessage(
    terminalId: string,
    message: TerminalServerMessage,
  ): void {
    this.terminals.broadcastToTerminal(terminalId, message);
  }

  recordDaemonSessionPlatform(sessionId: string, platform: HostPlatform): void {
    this.daemons.setSessionPlatform(sessionId, platform);
  }

  recordDaemonSessionLocalApiPort(
    sessionId: string,
    localApiPort: number | null,
  ): void {
    this.daemons.setSessionLocalApiPort(sessionId, localApiPort);
  }

  registerDaemon(sessionId: string, hostId: string, socket: HubSocket): void {
    this.daemons.register(sessionId, hostId, socket);
  }

  unregisterDaemon(sessionId: string, expectedSocket?: HubSocket): void {
    this.daemons.unregister(sessionId, expectedSocket);
  }

  isActiveDaemonSocket(sessionId: string, socket: HubSocket): boolean {
    return this.daemons.isActiveSocket(sessionId, socket);
  }

  hasDaemonForHost(hostId: string): boolean {
    return this.daemons.hasHost(hostId);
  }

  getDaemonDisconnectedAt(hostId: string): number | null {
    return this.daemons.getDisconnectedAt(hostId);
  }

  getDaemonSessionIdForHost(hostId: string): string | null {
    return this.daemons.getSessionIdForHost(hostId);
  }

  getDaemonPlatformForHost(hostId: string): HostPlatform | null {
    return this.daemons.getPlatformForHost(hostId);
  }

  getDaemonHeartbeat(
    sessionId: string,
    hostId: string,
  ): DaemonHeartbeatState | null {
    return this.daemons.getHeartbeat(sessionId, hostId);
  }

  recordDaemonHeartbeat(
    sessionId: string,
    heartbeat: DaemonHeartbeatState,
  ): void {
    this.daemons.recordHeartbeat(sessionId, heartbeat);
  }

  getEffectiveDaemonLeaseExpiresAt(
    sessionId: string,
    dbLeaseExpiresAt: number,
  ): number {
    return this.daemons.getEffectiveLeaseExpiresAt(sessionId, dbLeaseExpiresAt);
  }

  listDaemonLocalApiPorts(): number[] {
    return this.daemons.listLocalApiPorts();
  }

  listConnectedHostIds(): string[] {
    return this.daemons.listConnectedHostIds();
  }

  waitForDaemonForHost(
    hostId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.daemons.waitForHost(hostId, timeoutMs, signal);
  }

  waitForDaemonSessionClose(
    sessionId: string,
    timeoutMs: number,
  ): Promise<boolean> {
    return this.daemons.waitForSessionClose(sessionId, timeoutMs);
  }

  requestDaemonShutdown(sessionId: string): boolean {
    return this.daemons.requestShutdown(sessionId);
  }

  closeDaemonSession(
    sessionId: string,
    reason: HostDaemonSessionCloseReason,
  ): void {
    this.daemons.closeSession(sessionId, reason);
  }

  closeDaemonSessionSocket(
    sessionId: string,
    reason: HostDaemonSessionCloseReason,
  ): void {
    this.daemons.closeSocket(sessionId, reason);
  }

  scheduleDaemonDisconnect(
    sessionId: string,
    delayMs: number,
    callback: () => void,
  ): void {
    this.daemons.scheduleDisconnectTimer(sessionId, delayMs, callback);
  }

  scheduleHostDisconnectDeadline(
    hostId: string,
    kind: HostDisconnectDeadlineKind,
    delayMs: number,
    callback: () => void,
  ): void {
    this.daemons.scheduleHostDisconnectDeadline(
      hostId,
      kind,
      delayMs,
      callback,
    );
  }

  cancelPendingDaemonDisconnect(sessionId: string): void {
    this.daemons.cancelDisconnectTimer(sessionId);
  }

  requestHostOnlineRpc(args: {
    hostId: string;
    message: HostDaemonOnlineRpcRequestMessage;
    onSent?: (sessionId: string) => void;
    signal?: AbortSignal;
    timeoutMs: number;
  }): Promise<HostDaemonOnlineRpcResponseMessage> {
    return this.hostRpcs.request(args);
  }

  waitForHostOnlineRpcReply(args: {
    sessionId: string;
    requestId: string;
    signal: AbortSignal;
    timeoutMs: number;
  }): Promise<HostDaemonOnlineRpcResponseMessage> {
    return this.hostRpcs.waitForReply(args);
  }

  recordHostOnlineRpcResponse(
    args: RecordHostOnlineRpcResponseArgs,
  ): HostOnlineRpcResponseDisposition {
    return this.hostRpcs.deliverResponse(args);
  }

  registerThreadEventWaiter(
    threadId: string,
    timeoutMs: number,
  ): { promise: Promise<boolean>; cancel: () => void } {
    return this.clients.awaitThreadEvent(threadId, timeoutMs);
  }

  notifyThread(
    threadId: string,
    changes: ThreadChangeKind[],
    metadata?: ThreadChangeMetadata,
  ): void {
    this.clients.notifyThread(threadId, changes, metadata);
  }

  notifyThreadOpen(
    thread: { projectId: string; threadId: string },
    request: { split: ThreadOpenSplit; file: ThreadOpenFile | null },
  ): number {
    return this.clients.broadcastThreadOpen(thread, request);
  }

  notifyThreadPaneAction(
    thread: { projectId: string; threadId: string },
    action: ThreadPaneAction,
  ): number {
    return this.clients.broadcastThreadPaneAction(thread, action);
  }

  notifyPluginSignal(
    pluginId: string,
    channel: string,
    payload: unknown,
  ): number {
    return this.clients.broadcastPluginSignal(pluginId, channel, payload);
  }

  notifyProject(projectId: string, changes: ProjectChangeKind[]): void {
    this.clients.notifyProject(projectId, changes);
  }

  notifyEnvironment(
    environmentId: string,
    changes: EnvironmentChangeKind[],
  ): void {
    this.clients.notifyEnvironment(environmentId, changes);
  }

  notifyHost(hostId: string, changes: HostChangeKind[]): void {
    this.clients.notifyHost(hostId, changes);
  }

  notifySystem(changes: SystemChangeKind[]): void {
    this.clients.notifySystem(changes);
  }

  requestHostProtocolUpdateRetry(hostId: string): void {
    this.daemons.markProtocolUpdateRetry(hostId);
  }

  takeHostProtocolUpdateRetry(hostId: string): boolean {
    return this.daemons.consumeProtocolUpdateRetry(hostId);
  }

  sendDaemonMessage(
    hostId: string,
    message: HostDaemonServerWsMessage,
  ): boolean {
    return this.daemons.sendToHost(hostId, message);
  }

  sendDaemonSessionMessage(
    sessionId: string,
    message: HostDaemonServerWsMessage,
  ): boolean {
    return this.daemons.sendToSession(sessionId, message);
  }
}
