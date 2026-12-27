import { getHost } from "@cloudroom/db";
import { ApiError } from "../../errors.js";
import type { WorkSessionDeps } from "../../types.js";
import { requireConnectedHostSession } from "../lib/entity-lookup.js";
import type { HostNotConnectedStep } from "../lib/lifecycle-api-errors.js";
import { assertMachineLifecycleAdmission } from "../machines/lifecycle.js";
import { machineOpsForDb } from "../machines/orchestration-state.js";
import {
  resumeMachine,
  waitForMachineMaintenance,
} from "../machines/provider-orchestration.js";

function assertHostNotRemoving(phase: string | undefined): void {
  if (phase === "removing") {
    throw new ApiError(
      409,
      "machine_removing",
      "Machine removal has begun; wait for a replacement machine",
    );
  }
}

function loadLiveHost(deps: WorkSessionDeps, hostId: string) {
  const row = getHost(deps.db, hostId);
  if (row === null || row.destroyedAt !== null) {
    throw new ApiError(404, "host_not_found", "Host not found");
  }
  assertHostNotRemoving(row.phase);
  return row;
}

/**
 * Synchronous fast path for already-active hosts with no in-flight lifecycle
 * transition, preserving strict call ordering for back-to-back daemon RPCs.
 * Returns null whenever asynchronous wake or maintenance coordination is needed.
 */
export function tryEnsureHostSessionReadySync(
  deps: WorkSessionDeps,
  args: { hostId: string; refusal?: HostNotConnectedStep },
): ReturnType<typeof requireConnectedHostSession> | null {
  const host = loadLiveHost(deps, args.hostId);
  const ops = machineOpsForDb(deps.db);
  const needsAsyncWait =
    host.phase !== "active" ||
    ops.has("suspend", host.id) ||
    ops.has("resume", host.id) ||
    ops.has("remove", host.id);
  if (needsAsyncWait) {
    return null;
  }
  assertMachineLifecycleAdmission(deps, host.id);
  return requireConnectedHostSession(deps, host.id, args.refusal);
}

export async function ensureHostSessionReadyForWork(
  deps: WorkSessionDeps,
  args: { hostId: string; refusal?: HostNotConnectedStep },
) {
  const fastSession = tryEnsureHostSessionReadySync(deps, args);
  if (fastSession !== null) {
    return fastSession;
  }

  const host = loadLiveHost(deps, args.hostId);
  await waitForMachineMaintenance(deps, host.id);
  await resumeMachine(deps, host.id);
  assertMachineLifecycleAdmission(deps, host.id);

  assertHostNotRemoving(getHost(deps.db, host.id)?.phase);
  return requireConnectedHostSession(deps, host.id, args.refusal);
}
