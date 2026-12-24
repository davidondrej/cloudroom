import { useEffect, useMemo, useState } from "react";
import type { WebSocketConnectionState } from "@/lib/net/socket";
import { useServerConnectionState } from "../useServerConnectionState";

const DISCONNECT_GRACE_MS = 10_000;

export type ConnectionAwareQueryStatus = "loading" | "ready" | "unavailable";

interface QueryAvailabilitySnapshot {
  hasResolvedData: boolean;
  isFetching: boolean;
  isLoadingError: boolean;
  isRecoverableLoadingError?: boolean;
}

export interface ConnectionAwareQueryStateArgs extends QueryAvailabilitySnapshot {
  connectionGracePeriodElapsed: boolean;
  serverConnectionState: WebSocketConnectionState;
}

export function getConnectionAwareQueryState(
  args: ConnectionAwareQueryStateArgs,
): { status: ConnectionAwareQueryStatus } {
  if (args.hasResolvedData) {
    return { status: "ready" };
  }
  if (args.isFetching) {
    return { status: "loading" };
  }
  if (!args.isLoadingError) {
    return { status: "ready" };
  }

  const disconnectedWithinGrace =
    args.serverConnectionState !== "connected" &&
    !args.connectionGracePeriodElapsed;
  const recoverableWhileOnlineOrInGrace =
    Boolean(args.isRecoverableLoadingError) &&
    (args.serverConnectionState === "connected" ||
      !args.connectionGracePeriodElapsed);

  return disconnectedWithinGrace || recoverableWhileOnlineOrInGrace
    ? { status: "loading" }
    : { status: "unavailable" };
}

function useDisconnectGraceElapsed(
  connectionState: WebSocketConnectionState,
): boolean {
  const [graceExpired, setGraceExpired] = useState(false);

  useEffect(() => {
    if (connectionState === "connected") {
      setGraceExpired(false);
      return;
    }
    const handle = setTimeout(() => setGraceExpired(true), DISCONNECT_GRACE_MS);
    return () => clearTimeout(handle);
  }, [connectionState]);

  return graceExpired;
}

export function useConnectionAwareQueryState(
  snapshot: QueryAvailabilitySnapshot,
): { status: ConnectionAwareQueryStatus } {
  const serverConnectionState = useServerConnectionState();
  const connectionGracePeriodElapsed = useDisconnectGraceElapsed(
    serverConnectionState,
  );
  const {
    hasResolvedData,
    isFetching,
    isLoadingError,
    isRecoverableLoadingError,
  } = snapshot;

  return useMemo(
    () =>
      getConnectionAwareQueryState({
        connectionGracePeriodElapsed,
        hasResolvedData,
        isFetching,
        isLoadingError,
        isRecoverableLoadingError,
        serverConnectionState,
      }),
    [
      connectionGracePeriodElapsed,
      hasResolvedData,
      isFetching,
      isLoadingError,
      isRecoverableLoadingError,
      serverConnectionState,
    ],
  );
}
