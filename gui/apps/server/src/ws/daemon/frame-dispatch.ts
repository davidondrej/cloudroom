import { heartbeatSession } from "@cloudroom/db";
import type { HostDaemonDaemonWsMessage } from "@cloudroom/host-daemon-contract";
import { ApiError } from "../../errors.js";
import {
  notifyDaemonEnvironmentChange,
  recordDaemonEnvironmentMetadataChange,
} from "../../internal/environment-changes.js";
import {
  getInactiveSessionLogFields,
  requireAuthorizedOpenSession,
} from "../../internal/session-state.js";
import { syncDesktopBrowserTabs } from "../../services/desktop-browsers.js";
import { reportEnvironmentHookProgress } from "../../services/environments/environment-hooks.js";
import { readPrimaryHostIdFromDataDir } from "../../services/hosts/primary-host.js";
import { runtimeErrorLogFields } from "../../services/lib/error-log-fields.js";
import type { PluginService } from "../../services/plugins/plugin-service.js";
import { isLiteMode } from "../../services/system/lite-mode.js";
import type { AppDeps } from "../../types.js";

const LEASE_PERSIST_MAX_GAP_MS = 3_000;
const LEASE_PERSIST_MIN_GAP_MS = 250;

export interface DaemonTransportSocket {
  close(code?: number, reason?: string): void;
  send(data: string): void;
}

export type DaemonFrameDeps = Pick<
  AppDeps,
  "config" | "db" | "hub" | "logger" | "sharedPorts" | "terminalSessions"
>;

export type DaemonPluginCallbacks = Pick<
  PluginService,
  "handleHostSignal" | "handleHostWorkerExit"
>;

export interface DaemonSessionEnvelope {
  deps: DaemonFrameDeps;
  hostId: string;
  plugins?: DaemonPluginCallbacks;
  sessionId: string;
  socket: DaemonTransportSocket;
}

export function renewDaemonSessionLease(
  env: DaemonSessionEnvelope,
  mustWriteDb: boolean,
): void {
  const now = Date.now();
  const cached = env.deps.hub.getDaemonHeartbeat(env.sessionId, env.hostId);
  if (cached !== null && !mustWriteDb) {
    const throttleWindowMs = Math.min(
      LEASE_PERSIST_MAX_GAP_MS,
      Math.max(LEASE_PERSIST_MIN_GAP_MS, Math.floor(cached.leaseTimeoutMs / 4)),
    );
    if (now - cached.persistedAt < throttleWindowMs) {
      env.deps.hub.recordDaemonHeartbeat(env.sessionId, {
        ...cached,
        leaseExpiresAt: Math.max(
          now + cached.leaseTimeoutMs,
          cached.leaseExpiresAt + 1,
        ),
      });
      return;
    }
  }

  const openSession = requireAuthorizedOpenSession(env.deps.db, {
    hostId: env.hostId,
    sessionId: env.sessionId,
  });
  const nextExpiry = Math.max(
    now + openSession.leaseTimeoutMs,
    Math.max(openSession.leaseExpiresAt, cached?.leaseExpiresAt ?? 0) + 1,
  );
  heartbeatSession(env.deps.db, openSession.id, nextExpiry);
  env.deps.hub.recordDaemonHeartbeat(openSession.id, {
    leaseExpiresAt: nextExpiry,
    leaseTimeoutMs: openSession.leaseTimeoutMs,
    persistedAt: now,
  });
}

export function dispatchDaemonFrame(
  env: DaemonSessionEnvelope,
  frame: HostDaemonDaemonWsMessage,
): void {
  switch (frame.type) {
    case "heartbeat":
      // Only this computer's own daemon follows Lite mode, not joined machines.
      env.socket.send(
        JSON.stringify({
          type: "heartbeat-ack",
          liteMode:
            (isLiteMode() &&
              env.hostId === readPrimaryHostIdFromDataDir(env.deps.config)) ||
            undefined,
        }),
      );
      return;
    case "machine.shutdown-ack":
      return;
    case "environment-change":
      notifyDaemonEnvironmentChange(env.deps, {
        change: frame.change,
        environmentId: frame.environmentId,
        hostId: env.hostId,
      });
      return;
    case "environment-metadata-change":
      recordDaemonEnvironmentMetadataChange(env.deps, {
        environmentId: frame.environmentId,
        hostId: env.hostId,
        workspace: frame.workspace,
      });
      return;
    case "host-rpc.response": {
      const outcome = env.deps.hub.recordHostOnlineRpcResponse({
        message: frame,
        sessionId: env.sessionId,
      });
      if (outcome.handled) {
        return;
      }
      if (outcome.reason === "session_mismatch") {
        env.deps.logger.warn(
          {
            commandType: frame.commandType,
            expectedSessionId: outcome.expectedSessionId,
            requestId: frame.requestId,
            sessionId: env.sessionId,
          },
          "Ignoring host RPC response from mismatched daemon session",
        );
      } else {
        env.deps.logger.debug(
          {
            commandType: frame.commandType,
            requestId: frame.requestId,
            sessionId: env.sessionId,
          },
          "Ignoring stale host RPC response",
        );
      }
      return;
    }
    case "connect-tunnel.identity":
      env.deps.sharedPorts.recordTunnelIdentity(env.hostId, frame.identity);
      return;
    case "desktop-browser.changed": {
      const target = {
        generation: frame.generation,
        hostId: env.hostId,
        instanceId: frame.instanceId,
        threadId: frame.threadId,
      };
      try {
        syncDesktopBrowserTabs(env.deps, target, frame.tabs);
      } catch (error) {
        env.deps.logger.warn(
          {
            sessionId: env.sessionId,
            ...target,
            ...runtimeErrorLogFields(env.deps.config, error),
          },
          "Dropping desktop browser snapshot the server cannot apply",
        );
      }
      return;
    }
    case "environment.hook.progress":
      reportEnvironmentHookProgress(env.deps, env.hostId, frame);
      return;
    case "plugin-host.worker-exited":
      env.plugins?.handleHostWorkerExit({
        authenticatedHostId: env.hostId,
        generation: frame.generation,
        pluginId: frame.pluginId,
      });
      return;
    case "plugin-host.signal":
      env.plugins?.handleHostSignal({
        authenticatedHostId: env.hostId,
        generation: frame.generation,
        payload: frame.payload,
        pluginId: frame.pluginId,
        signal: frame.signal,
      });
      return;
    default:
      env.deps.terminalSessions.handleDaemonTerminalMessage({
        hostId: env.hostId,
        message: frame,
        sessionId: env.sessionId,
      });
  }
}

export function closeDaemonSocketOnFrameError(
  env: DaemonSessionEnvelope,
  frameType: HostDaemonDaemonWsMessage["type"],
  error: unknown,
): void {
  if (error instanceof ApiError && error.body.code === "inactive_session") {
    env.deps.logger.info(
      getInactiveSessionLogFields(env.deps.db, {
        authenticatedHostId: env.hostId,
        now: Date.now(),
        sessionId: env.sessionId,
      }),
      "Daemon heartbeat for inactive session, closing socket",
    );
    env.socket.close(1008, "inactive-session");
    return;
  }

  if (error instanceof ApiError && error.status === 403) {
    env.deps.logger.warn(
      {
        sessionId: env.sessionId,
        ...runtimeErrorLogFields(env.deps.config, error),
      },
      "Daemon heartbeat for unauthorized session, closing socket",
    );
    env.socket.close(1008, "unauthorized-session");
    return;
  }

  env.deps.logger.warn(
    {
      messageType: frameType,
      sessionId: env.sessionId,
      ...runtimeErrorLogFields(env.deps.config, error),
    },
    "Daemon message rejected, closing socket",
  );
  env.socket.close(1008, "inactive-session");
}
