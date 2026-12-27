import { setTimeout as sleep } from "node:timers/promises";
import {
  findEnvironmentPathClaim,
  getPreparingEnvironment,
  type EnvironmentRow,
} from "@cloudroom/db";
import { canonicalizeHostPath, isAbsoluteHostPath } from "@cloudroom/domain";
import { ApiError } from "../../errors.js";
import type { WorkSessionDeps } from "../../types.js";
import {
  getHostPathFlavorForHost,
  invalidHostPathMessage,
} from "../lib/host-path.js";

export const CHECKOUT_BUSY_MESSAGE =
  "Cannot checkout branch while another thread is using this workspace";

const PATH_WAIT_TIMEOUT_MS = 15_000;
const PATH_WAIT_POLL_MS = 250;
const PATH_WAIT_EXPIRED_MESSAGE =
  "Another thread is starting in this folder. Try again in a few seconds.";

interface PathCheckInput {
  hostId: string;
  path: string | null;
  threadId: string | null;
}

function findBlockingPathClaim(
  deps: WorkSessionDeps,
  args: PathCheckInput,
): EnvironmentRow | null {
  if (args.path === null) {
    return null;
  }
  const flavor = getHostPathFlavorForHost(deps, args.hostId);
  if (flavor === "windows" && !isAbsoluteHostPath(args.path, flavor)) {
    throw new ApiError(400, "invalid_request", invalidHostPathMessage(flavor));
  }
  if (findEnvironmentPathClaim(deps.db, args.hostId, null, null) === null) {
    return null;
  }
  const normalizedPath = canonicalizeHostPath(args.path, flavor);
  const ownedPrep =
    args.threadId !== null
      ? getPreparingEnvironment(deps.db, args.threadId)
      : null;
  return findEnvironmentPathClaim(
    deps.db,
    args.hostId,
    normalizedPath,
    ownedPrep,
  );
}

export function assertEnvironmentPathAvailable(
  deps: WorkSessionDeps,
  args: PathCheckInput,
): void {
  if (findBlockingPathClaim(deps, args) !== null) {
    throw new ApiError(409, "workspace_busy", CHECKOUT_BUSY_MESSAGE);
  }
}

export async function waitForEnvironmentPathAvailable(
  deps: WorkSessionDeps,
  args: PathCheckInput,
): Promise<void> {
  const expiresAt = Date.now() + PATH_WAIT_TIMEOUT_MS;
  while (true) {
    const blocker = findBlockingPathClaim(deps, args);
    if (blocker === null) {
      return;
    }
    if (blocker.status === "error" && blocker.ownerThreadId !== null) {
      throw new ApiError(
        409,
        "workspace_busy",
        `Thread ${blocker.ownerThreadId} failed to set up in this folder and still holds it. Archive or retry it.`,
      );
    }
    if (Date.now() >= expiresAt) {
      throw new ApiError(409, "workspace_busy", PATH_WAIT_EXPIRED_MESSAGE);
    }
    await sleep(PATH_WAIT_POLL_MS);
  }
}
