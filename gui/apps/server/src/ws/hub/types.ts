import type { ChangedMessage } from "@cloudroom/domain";
import type { HostDaemonOnlineRpcResponseMessage } from "@cloudroom/host-daemon-contract";

export interface HubSocket {
  close(code?: number, reason?: string): void;
  raw?: { bufferedAmount: number };
  send(data: string): void;
}

export type ServerChangedMessage =
  | (Extract<
      ChangedMessage,
      { entity: "thread" | "project" | "environment" | "host" }
    > & { id: string })
  | Extract<ChangedMessage, { entity: "system" }>;

export type ChangedMessageListener = (message: ServerChangedMessage) => void;

export const HOST_DISCONNECT_DEADLINE_KINDS = ["setup", "work"] as const;
export type HostDisconnectDeadlineKind =
  (typeof HOST_DISCONNECT_DEADLINE_KINDS)[number];

export interface DaemonHeartbeatState {
  leaseExpiresAt: number;
  leaseTimeoutMs: number;
  persistedAt: number;
}

export interface RecordHostOnlineRpcResponseArgs {
  message: HostDaemonOnlineRpcResponseMessage;
  sessionId: string;
}

export type HostOnlineRpcResponseDisposition =
  | { handled: true }
  | { handled: false; reason: "stale" }
  | {
      expectedSessionId: string;
      handled: false;
      reason: "session_mismatch";
    };

export class HostOnlineRpcCancelledError extends Error {
  constructor() {
    super("Host RPC cancelled");
    this.name = "HostOnlineRpcCancelledError";
  }
}

export class HostOnlineRpcTimeoutError extends Error {
  constructor() {
    super("Timed out waiting for host RPC response");
    this.name = "HostOnlineRpcTimeoutError";
  }
}

export class HostOnlineRpcUnavailableError extends Error {
  constructor() {
    super("Host daemon is not connected");
    this.name = "HostOnlineRpcUnavailableError";
  }
}
