import {
  hasHostDaemonWebSocketProtocol,
  hostDaemonDaemonWsMessageSchema,
} from "@cloudroom/host-daemon-contract";
import { ApiError } from "../errors.js";
import { verifyAuthenticatedDaemon } from "../internal/auth.js";
import { handleDaemonSocketClosed } from "../internal/session-owner-side-effects.js";
import { requireAuthorizedOpenSession } from "../internal/session-state.js";
import { resumeEnvironmentProvisioningForHost } from "../services/environments/environment-engine.js";
import { runEventLoopWorkSync } from "../services/system/event-loop-work.js";
import { reconnectTerminals } from "../services/terminals/reconnect.js";
import { requestQueuedMessageDispatch } from "../services/threads/queued-message-dispatch.js";
import { stopArchivedThreadsStillRunning } from "../services/threads/thread-lifecycle.js";
import type {
  AppDeps,
  LoggedPendingInteractionWorkSessionDeps,
} from "../types.js";
import {
  closeDaemonSocketOnFrameError,
  dispatchDaemonFrame,
  renewDaemonSessionLease,
  type DaemonFrameDeps,
  type DaemonPluginCallbacks,
  type DaemonSessionEnvelope,
  type DaemonTransportSocket,
} from "./daemon/frame-dispatch.js";
import { parseSocketMessage } from "./decode-payload.js";

export async function validateDaemonWebSocket(
  deps: Pick<AppDeps, "db" | "machineAuth">,
  handshake: {
    authorizationHeader: string | undefined;
    protocolHeader: string | undefined;
    sessionId: string | null;
  },
): Promise<{ hostId: string; sessionId: string }> {
  if (!handshake.sessionId) {
    throw new ApiError(401, "unauthorized", "Unauthorized");
  }
  if (!hasHostDaemonWebSocketProtocol(handshake.protocolHeader)) {
    throw new ApiError(
      400,
      "invalid_request",
      "Unsupported host daemon websocket protocol",
    );
  }

  const identity = await verifyAuthenticatedDaemon(
    deps,
    handshake.authorizationHeader,
  );
  const session = requireAuthorizedOpenSession(deps.db, {
    hostId: identity.hostId,
    sessionId: handshake.sessionId,
  });
  return { hostId: session.hostId, sessionId: session.id };
}

export function onDaemonSocketOpen(
  deps: LoggedPendingInteractionWorkSessionDeps &
    Pick<AppDeps, "hub" | "logger" | "sharedPorts"> &
    Partial<Pick<AppDeps, "watchInterests">>,
  connection: {
    hostId: string;
    sessionId: string;
    socket: DaemonTransportSocket;
  },
): void {
  const { hostId, sessionId, socket } = connection;
  deps.logger.info({ hostId, sessionId }, "Daemon WebSocket opened");
  deps.hub.registerDaemon(sessionId, hostId, socket);
  stopArchivedThreadsStillRunning(deps, hostId, sessionId);
  deps.sharedPorts.pushCurrentSharedPortsForHost(hostId);
  deps.watchInterests?.syncWatchSetForConnectedHost(hostId);
  void reconnectTerminals(deps, hostId).catch((error) => {
    deps.logger.warn(
      { err: error, hostId, sessionId },
      "Terminals did not reconnect",
    );
  });
  // Queued dispatches parked on `host-offline` have no timer; daemon attach wakes them.
  requestQueuedMessageDispatch(deps, { hostId, kind: "host-connected" });
  void resumeEnvironmentProvisioningForHost(deps, { hostId }).catch((error) => {
    deps.logger.warn(
      { err: error, hostId, sessionId },
      "Environment provisioning reconnect resume failed",
    );
  });
}

export function onDaemonSocketMessage(
  deps: DaemonFrameDeps,
  incoming: {
    hostId: string;
    raw: unknown;
    sessionId: string;
    socket: DaemonTransportSocket;
  },
  plugins?: DaemonPluginCallbacks,
): void {
  const frame = parseSocketMessage(
    incoming.socket,
    incoming.raw,
    hostDaemonDaemonWsMessageSchema,
  );
  if (frame === null) {
    return;
  }

  const envelope: DaemonSessionEnvelope = {
    deps,
    hostId: incoming.hostId,
    plugins,
    sessionId: incoming.sessionId,
    socket: incoming.socket,
  };
  try {
    runEventLoopWorkSync(`ws:daemon ${frame.type}`, () => {
      renewDaemonSessionLease(envelope, frame.type === "heartbeat");
      dispatchDaemonFrame(envelope, frame);
    });
  } catch (error) {
    closeDaemonSocketOnFrameError(envelope, frame.type, error);
  }
}

export function onDaemonSocketClose(
  deps: LoggedPendingInteractionWorkSessionDeps & Pick<AppDeps, "sharedPorts">,
  sessionId: string,
  code?: number,
  socket?: DaemonTransportSocket,
): void {
  if (
    socket !== undefined &&
    !deps.hub.isActiveDaemonSocket(sessionId, socket)
  ) {
    return;
  }
  handleDaemonSocketClosed(deps, { code, sessionId });
}
