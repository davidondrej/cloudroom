import type {
  HostDaemonOnlineRpcRequestMessage,
  HostDaemonOnlineRpcResponseMessage,
} from "@cloudroom/host-daemon-contract";
import type { DaemonSessionRegistry } from "./daemon-registry.js";
import {
  HostOnlineRpcCancelledError,
  HostOnlineRpcTimeoutError,
  HostOnlineRpcUnavailableError,
  type HostOnlineRpcResponseDisposition,
  type RecordHostOnlineRpcResponseArgs,
} from "./types.js";

interface PendingRpcCall {
  cleanupAbort?: () => void;
  reject: (reason: Error) => void;
  resolve: (response: HostDaemonOnlineRpcResponseMessage) => void;
  sessionId: string;
  timer: ReturnType<typeof setTimeout>;
}

export class HostRpcBroker {
  private readonly pendingByRequestId = new Map<string, PendingRpcCall>();

  constructor(private readonly daemons: DaemonSessionRegistry) {}

  request(args: {
    hostId: string;
    message: HostDaemonOnlineRpcRequestMessage;
    onSent?: (sessionId: string) => void;
    signal?: AbortSignal;
    timeoutMs: number;
  }): Promise<HostDaemonOnlineRpcResponseMessage> {
    if (args.signal?.aborted) {
      return Promise.reject(new HostOnlineRpcCancelledError());
    }
    const session = this.daemons.getActiveSessionForHost(args.hostId);
    if (!session) {
      return Promise.reject(new HostOnlineRpcUnavailableError());
    }

    return new Promise<HostDaemonOnlineRpcResponseMessage>(
      (resolve, reject) => {
        const entry = this.registerWaiter({
          reject,
          requestId: args.message.requestId,
          resolve,
          sessionId: session.sessionId,
          timeoutMs: args.timeoutMs,
        });

        try {
          session.socket.send(JSON.stringify(args.message));
        } catch (error) {
          this.removeWaiter(args.message.requestId, entry);
          reject(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        args.onSent?.(session.sessionId);
      },
    );
  }

  /** Waits for a reply to an already-transmitted request without resending it. */
  waitForReply(args: {
    sessionId: string;
    requestId: string;
    signal: AbortSignal;
    timeoutMs: number;
  }): Promise<HostDaemonOnlineRpcResponseMessage> {
    if (args.signal.aborted) {
      return Promise.reject(new HostOnlineRpcCancelledError());
    }
    if (!this.daemons.getSession(args.sessionId)) {
      return Promise.reject(new HostOnlineRpcUnavailableError());
    }

    return new Promise<HostDaemonOnlineRpcResponseMessage>(
      (resolve, reject) => {
        this.registerWaiter({
          reject,
          requestId: args.requestId,
          resolve,
          sessionId: args.sessionId,
          signal: args.signal,
          timeoutMs: args.timeoutMs,
        });
      },
    );
  }

  deliverResponse(
    args: RecordHostOnlineRpcResponseArgs,
  ): HostOnlineRpcResponseDisposition {
    const entry = this.pendingByRequestId.get(args.message.requestId);
    if (!entry) {
      return { handled: false, reason: "stale" };
    }
    if (entry.sessionId !== args.sessionId) {
      return {
        expectedSessionId: entry.sessionId,
        handled: false,
        reason: "session_mismatch",
      };
    }
    this.removeWaiter(args.message.requestId, entry);
    entry.resolve(args.message);
    return { handled: true };
  }

  failSessionRequests(sessionId: string): void {
    for (const [requestId, entry] of [...this.pendingByRequestId]) {
      if (entry.sessionId !== sessionId) {
        continue;
      }
      this.removeWaiter(requestId, entry);
      entry.reject(new HostOnlineRpcUnavailableError());
    }
  }

  private registerWaiter(args: {
    reject: (reason: Error) => void;
    requestId: string;
    resolve: (response: HostDaemonOnlineRpcResponseMessage) => void;
    sessionId: string;
    signal?: AbortSignal;
    timeoutMs: number;
  }): PendingRpcCall {
    const entry: PendingRpcCall = {
      reject: args.reject,
      resolve: args.resolve,
      sessionId: args.sessionId,
      timer: setTimeout(() => {
        this.removeWaiter(args.requestId, entry);
        args.reject(new HostOnlineRpcTimeoutError());
      }, args.timeoutMs),
    };

    if (args.signal) {
      const handleAbort = () => {
        this.removeWaiter(args.requestId, entry);
        args.reject(new HostOnlineRpcCancelledError());
      };
      args.signal.addEventListener("abort", handleAbort, { once: true });
      entry.cleanupAbort = () => {
        args.signal?.removeEventListener("abort", handleAbort);
      };
    }

    this.pendingByRequestId.set(args.requestId, entry);
    return entry;
  }

  private removeWaiter(requestId: string, entry: PendingRpcCall): void {
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    if (this.pendingByRequestId.get(requestId) === entry) {
      this.pendingByRequestId.delete(requestId);
    }
  }
}
