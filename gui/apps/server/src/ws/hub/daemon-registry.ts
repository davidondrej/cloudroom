import type {
  HostDaemonServerWsMessage,
  HostDaemonSessionCloseReason,
  HostPlatform,
} from "@cloudroom/host-daemon-contract";
import {
  HOST_DISCONNECT_DEADLINE_KINDS,
  type DaemonHeartbeatState,
  type HostDisconnectDeadlineKind,
  type HubSocket,
} from "./types.js";

export interface DaemonSessionRecord {
  heartbeat: DaemonHeartbeatState | null;
  hostId: string;
  localApiPort: number | null;
  platform: HostPlatform;
  sessionId: string;
  socket: HubSocket;
}

interface PendingSessionMeta {
  localApiPort?: number | null;
  platform?: HostPlatform;
}

interface HostDeadlineState {
  firedKinds: Set<HostDisconnectDeadlineKind>;
  timers: Map<HostDisconnectDeadlineKind, ReturnType<typeof setTimeout>>;
}

interface RegistrationWaiter {
  cleanupAbort?: () => void;
  resolve: (registered: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CloseWaiter {
  resolve: (closed: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface DaemonRegistryCallbacks {
  onHostConnected: (hostId: string) => void;
  onSessionUnregistered: (sessionId: string) => void;
}

export class DaemonSessionRegistry {
  private readonly sessions = new Map<string, DaemonSessionRecord>();
  private readonly pendingMeta = new Map<string, PendingSessionMeta>();
  private readonly activeSessionByHost = new Map<string, string>();
  // In-memory drop timestamps only: after server restart no host counts as freshly dropped (#879).
  private readonly disconnectedAtByHost = new Map<string, number>();
  private readonly disconnectTimersBySession = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  // Keyed by host rather than session so an HTTP-only open without a socket never clears deadlines (#1956).
  private readonly hostDeadlines = new Map<string, HostDeadlineState>();
  private readonly registrationWaiters = new Map<
    string,
    Set<RegistrationWaiter>
  >();
  private readonly closeWaiters = new Map<string, Set<CloseWaiter>>();
  private readonly protocolRetryHosts = new Set<string>();

  constructor(private readonly callbacks: DaemonRegistryCallbacks) {}

  setSessionPlatform(sessionId: string, platform: HostPlatform): void {
    const active = this.sessions.get(sessionId);
    if (active) {
      active.platform = platform;
    }
    const meta = this.pendingMeta.get(sessionId) ?? {};
    meta.platform = platform;
    this.pendingMeta.set(sessionId, meta);
  }

  setSessionLocalApiPort(sessionId: string, localApiPort: number | null): void {
    const active = this.sessions.get(sessionId);
    if (active) {
      active.localApiPort = localApiPort;
    }
    const meta = this.pendingMeta.get(sessionId) ?? {};
    meta.localApiPort = localApiPort;
    this.pendingMeta.set(sessionId, meta);
  }

  register(sessionId: string, hostId: string, socket: HubSocket): void {
    this.cancelDisconnectTimer(sessionId);

    const priorSessionId = this.activeSessionByHost.get(hostId);
    if (priorSessionId && priorSessionId !== sessionId) {
      this.cancelDisconnectTimer(priorSessionId);
      this.unregister(priorSessionId);
    }

    this.resetHostDeadlines(hostId);

    const meta = this.pendingMeta.get(sessionId);
    this.sessions.set(sessionId, {
      heartbeat: null,
      hostId,
      localApiPort: meta?.localApiPort ?? null,
      platform: meta?.platform ?? "unknown",
      sessionId,
      socket,
    });
    this.disconnectedAtByHost.delete(hostId);
    this.activeSessionByHost.set(hostId, sessionId);

    this.settleRegistrationWaiters(hostId);
    this.callbacks.onHostConnected(hostId);
  }

  unregister(sessionId: string, expectedSocket?: HubSocket): boolean {
    const record = this.sessions.get(sessionId);
    if (!record) {
      return false;
    }
    if (expectedSocket !== undefined && record.socket !== expectedSocket) {
      return false;
    }
    this.sessions.delete(sessionId);
    this.pendingMeta.delete(sessionId);
    this.callbacks.onSessionUnregistered(sessionId);

    if (this.activeSessionByHost.get(record.hostId) === sessionId) {
      this.activeSessionByHost.delete(record.hostId);
      this.disconnectedAtByHost.set(record.hostId, Date.now());
    }

    const waiters = this.closeWaiters.get(sessionId);
    if (waiters) {
      this.closeWaiters.delete(sessionId);
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(true);
      }
    }
    return true;
  }

  isActiveSocket(sessionId: string, socket: HubSocket): boolean {
    return this.sessions.get(sessionId)?.socket === socket;
  }

  getActiveSessionForHost(hostId: string): DaemonSessionRecord | null {
    const sessionId = this.activeSessionByHost.get(hostId);
    if (!sessionId) {
      return null;
    }
    return this.sessions.get(sessionId) ?? null;
  }

  getSession(sessionId: string): DaemonSessionRecord | null {
    return this.sessions.get(sessionId) ?? null;
  }

  hasHost(hostId: string): boolean {
    return this.getActiveSessionForHost(hostId) !== null;
  }

  getDisconnectedAt(hostId: string): number | null {
    return this.disconnectedAtByHost.get(hostId) ?? null;
  }

  getSessionIdForHost(hostId: string): string | null {
    return this.getActiveSessionForHost(hostId)?.sessionId ?? null;
  }

  getPlatformForHost(hostId: string): HostPlatform | null {
    return this.getActiveSessionForHost(hostId)?.platform ?? null;
  }

  getHeartbeat(sessionId: string, hostId: string): DaemonHeartbeatState | null {
    const record = this.sessions.get(sessionId);
    return record?.hostId === hostId ? record.heartbeat : null;
  }

  recordHeartbeat(sessionId: string, heartbeat: DaemonHeartbeatState): void {
    const record = this.sessions.get(sessionId);
    if (record) {
      record.heartbeat = heartbeat;
    }
  }

  getEffectiveLeaseExpiresAt(
    sessionId: string,
    dbLeaseExpiresAt: number,
  ): number {
    const cached = this.sessions.get(sessionId)?.heartbeat?.leaseExpiresAt;
    return cached !== undefined && cached > dbLeaseExpiresAt
      ? cached
      : dbLeaseExpiresAt;
  }

  listLocalApiPorts(): number[] {
    const uniquePorts = new Set<number>();
    for (const record of this.sessions.values()) {
      if (record.localApiPort !== null) {
        uniquePorts.add(record.localApiPort);
      }
    }
    return [...uniquePorts].sort((a, b) => a - b);
  }

  listConnectedHostIds(): string[] {
    return [...this.activeSessionByHost.keys()];
  }

  waitForHost(
    hostId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) {
      return Promise.resolve(false);
    }
    if (this.hasHost(hostId)) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const waiter: RegistrationWaiter = {
        resolve,
        timer: setTimeout(() => {
          this.removeRegistrationWaiter(hostId, waiter);
          resolve(false);
        }, timeoutMs),
      };
      if (signal) {
        const handleAbort = () => {
          this.removeRegistrationWaiter(hostId, waiter);
          resolve(false);
        };
        signal.addEventListener("abort", handleAbort, { once: true });
        waiter.cleanupAbort = () => {
          signal.removeEventListener("abort", handleAbort);
        };
      }
      let waiters = this.registrationWaiters.get(hostId);
      if (!waiters) {
        waiters = new Set();
        this.registrationWaiters.set(hostId, waiters);
      }
      waiters.add(waiter);
    });
  }

  waitForSessionClose(sessionId: string, timeoutMs: number): Promise<boolean> {
    if (!this.sessions.has(sessionId)) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const waiter: CloseWaiter = {
        resolve,
        timer: setTimeout(() => {
          const group = this.closeWaiters.get(sessionId);
          group?.delete(waiter);
          if (group?.size === 0) {
            this.closeWaiters.delete(sessionId);
          }
          resolve(false);
        }, timeoutMs),
      };
      let group = this.closeWaiters.get(sessionId);
      if (!group) {
        group = new Set();
        this.closeWaiters.set(sessionId, group);
      }
      group.add(waiter);
    });
  }

  requestShutdown(sessionId: string): boolean {
    const record = this.sessions.get(sessionId);
    if (!record) {
      return false;
    }
    record.socket.send(JSON.stringify({ type: "machine.shutdown" }));
    return true;
  }

  closeSession(sessionId: string, reason: HostDaemonSessionCloseReason): void {
    const record = this.sessions.get(sessionId);
    if (record) {
      record.socket.send(JSON.stringify({ type: "session-close", reason }));
    }
    this.closeSocket(sessionId, reason);
  }

  closeSocket(sessionId: string, reason: HostDaemonSessionCloseReason): void {
    this.cancelDisconnectTimer(sessionId);
    const record = this.sessions.get(sessionId);
    if (!record) {
      return;
    }
    record.socket.close(1000, reason);
    this.unregister(sessionId);
  }

  scheduleDisconnectTimer(
    sessionId: string,
    delayMs: number,
    callback: () => void,
  ): void {
    this.cancelDisconnectTimer(sessionId);
    const timer = setTimeout(() => {
      this.disconnectTimersBySession.delete(sessionId);
      callback();
    }, delayMs);
    this.disconnectTimersBySession.set(sessionId, timer);
  }

  cancelDisconnectTimer(sessionId: string): void {
    const timer = this.disconnectTimersBySession.get(sessionId);
    if (!timer) {
      return;
    }
    clearTimeout(timer);
    this.disconnectTimersBySession.delete(sessionId);
  }

  /** Keeps a running deadline; only a registered socket cancels it. */
  scheduleHostDisconnectDeadline(
    hostId: string,
    kind: HostDisconnectDeadlineKind,
    delayMs: number,
    callback: () => void,
  ): void {
    let state = this.hostDeadlines.get(hostId);
    if (!state) {
      state = { firedKinds: new Set(), timers: new Map() };
      this.hostDeadlines.set(hostId, state);
    }
    if (state.timers.has(kind) || state.firedKinds.has(kind)) {
      return;
    }
    const timer = setTimeout(() => {
      state.timers.delete(kind);
      if (kind === "setup") {
        state.firedKinds.add(kind);
      }
      callback();
    }, delayMs);
    state.timers.set(kind, timer);
  }

  markProtocolUpdateRetry(hostId: string): void {
    this.protocolRetryHosts.add(hostId);
  }

  consumeProtocolUpdateRetry(hostId: string): boolean {
    return this.protocolRetryHosts.delete(hostId);
  }

  sendToHost(hostId: string, message: HostDaemonServerWsMessage): boolean {
    const sessionId = this.activeSessionByHost.get(hostId);
    if (!sessionId) {
      return false;
    }
    return this.sendToSession(sessionId, message);
  }

  sendToSession(
    sessionId: string,
    message: HostDaemonServerWsMessage,
  ): boolean {
    const record = this.sessions.get(sessionId);
    if (!record) {
      return false;
    }
    record.socket.send(JSON.stringify(message));
    return true;
  }

  private resetHostDeadlines(hostId: string): void {
    const state = this.hostDeadlines.get(hostId);
    if (!state) {
      return;
    }
    for (const kind of HOST_DISCONNECT_DEADLINE_KINDS) {
      const timer = state.timers.get(kind);
      if (timer) {
        clearTimeout(timer);
        state.timers.delete(kind);
      }
      state.firedKinds.delete(kind);
    }
    this.hostDeadlines.delete(hostId);
  }

  private removeRegistrationWaiter(
    hostId: string,
    waiter: RegistrationWaiter,
  ): void {
    clearTimeout(waiter.timer);
    waiter.cleanupAbort?.();
    const group = this.registrationWaiters.get(hostId);
    if (!group) {
      return;
    }
    group.delete(waiter);
    if (group.size === 0) {
      this.registrationWaiters.delete(hostId);
    }
  }

  private settleRegistrationWaiters(hostId: string): void {
    const group = this.registrationWaiters.get(hostId);
    if (!group) {
      return;
    }
    this.registrationWaiters.delete(hostId);
    for (const waiter of group) {
      clearTimeout(waiter.timer);
      waiter.cleanupAbort?.();
      waiter.resolve(true);
    }
  }
}
