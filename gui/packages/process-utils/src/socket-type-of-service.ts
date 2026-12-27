import {
  getDefaultAutoSelectFamilyAttemptTimeout,
  setDefaultAutoSelectFamilyAttemptTimeout,
  Socket,
} from "node:net";

const MIN_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 2_000;

/**
 * Node 24 defaults Happy Eyeballs to 250ms per address family, which kills
 * dual-stack Cloudflare connections (sandboxes, Connect tunnel) with ETIMEDOUT
 * on high-latency Wi-Fi or VPNs. Raise the floor without lowering higher values.
 */
export function raiseAutoSelectFamilyAttemptTimeout(
  minMs: number = MIN_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS,
): void {
  if (
    typeof getDefaultAutoSelectFamilyAttemptTimeout === "function" &&
    typeof setDefaultAutoSelectFamilyAttemptTimeout === "function" &&
    getDefaultAutoSelectFamilyAttemptTimeout() < minMs
  ) {
    setDefaultAutoSelectFamilyAttemptTimeout(minMs);
  }
}

function isEinvalError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EINVAL";
}

export function installSocketTypeOfServiceGuard(): void {
  const setTypeOfService: unknown = Reflect.get(
    Socket.prototype,
    "setTypeOfService",
  );
  if (typeof setTypeOfService !== "function") {
    return;
  }
  Reflect.set(
    Socket.prototype,
    "setTypeOfService",
    function (this: Socket, tos: number): Socket {
      try {
        return Reflect.apply(setTypeOfService, this, [tos]);
      } catch (error) {
        if (isEinvalError(error)) {
          return this;
        }
        throw error;
      }
    },
  );
}
