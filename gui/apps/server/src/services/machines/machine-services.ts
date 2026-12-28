import type { DbConnection } from "@cloudroom/db";
import type { AppDeps } from "../../types.js";
import { weakMapGetOrCreate } from "../lib/per-db-registry.js";
import { createMachineEnrollmentService } from "./enrollments.js";
import { serverAccess } from "./server-access.js";

export type MachineEnrollmentService = ReturnType<
  typeof createMachineEnrollmentService
>;

type EnrollmentRegistryDeps = Pick<
  AppDeps,
  "db" | "hub" | "logger" | "machineAuth"
>;

const enrollmentServicesByDb = new WeakMap<
  DbConnection,
  MachineEnrollmentService
>();

export function getMachineEnrollmentService(
  deps: EnrollmentRegistryDeps,
): MachineEnrollmentService {
  return weakMapGetOrCreate(enrollmentServicesByDb, deps.db, () => {
    const { db, hub, machineAuth } = deps;
    return createMachineEnrollmentService({
      db,
      isConnected: (id) => hub.hasDaemonForHost(id),
      machineAuth,
      serverAccess: {
        resolve: (grantRequest) => serverAccess.resolve(deps, grantRequest),
      },
    });
  });
}
