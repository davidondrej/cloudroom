import type { DbConnection } from "@cloudroom/db";
import type { AppDeps } from "../../types.js";
import { createMachineEnrollmentService } from "./enrollments.js";
import { serverAccess } from "./server-access.js";

export type MachineEnrollmentService = ReturnType<
  typeof createMachineEnrollmentService
>;

type EnrollmentRegistryDeps = Pick<
  AppDeps,
  "db" | "hub" | "logger" | "machineAuth"
>;

class EnrollmentServicePool {
  private readonly byDb = new WeakMap<DbConnection, MachineEnrollmentService>();

  obtain(deps: EnrollmentRegistryDeps): MachineEnrollmentService {
    const cached = this.byDb.get(deps.db);
    if (cached !== undefined) {
      return cached;
    }

    const { db, hub, machineAuth } = deps;
    const created = createMachineEnrollmentService({
      db,
      isConnected: (id) => hub.hasDaemonForHost(id),
      machineAuth,
      serverAccess: {
        resolve: (grantRequest) => serverAccess.resolve(deps, grantRequest),
      },
    });
    this.byDb.set(db, created);
    return created;
  }
}

const pool = new EnrollmentServicePool();

export function getMachineEnrollmentService(
  deps: EnrollmentRegistryDeps,
): MachineEnrollmentService {
  return pool.obtain(deps);
}
