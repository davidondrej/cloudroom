import type {
  DbConnection,
  DbNotifier,
  DbQueryConnection,
  DbTransaction,
} from "@cloudroom/db";
import {
  applyEnvironmentLifecycleEvent,
  applyEnvironmentLifecycleEventInTransaction,
  type ApplyEnvironmentLifecycleEventArgs,
  type ApplyEnvironmentLifecycleEventOutcome,
} from "@cloudroom/db/internal-environment-lifecycle";
import type { ServerLogger } from "../../types.js";

function logIfSkipped(
  logger: ServerLogger,
  input: ApplyEnvironmentLifecycleEventArgs,
  result: ApplyEnvironmentLifecycleEventOutcome,
): ApplyEnvironmentLifecycleEventOutcome {
  if (!result.applied) {
    logger.info(
      {
        detail: result.detail,
        environmentId: input.environmentId,
        event: input.event.type,
        reason: result.reason,
      },
      "Environment lifecycle event not applied",
    );
  }
  return result;
}

export function applyLoggedEnvironmentLifecycleEvent(
  deps: { db: DbQueryConnection; hub: DbNotifier; logger: ServerLogger },
  args: ApplyEnvironmentLifecycleEventArgs,
): ApplyEnvironmentLifecycleEventOutcome {
  if ("$client" in deps.db) {
    const outcome = applyEnvironmentLifecycleEvent(
      deps.db as DbConnection,
      deps.hub,
      args,
    );
    return logIfSkipped(deps.logger, args, outcome);
  }
  const outcome = applyEnvironmentLifecycleEventInTransaction(deps.db, args);
  if (outcome.applied) {
    deps.hub.notifyEnvironment(args.environmentId, outcome.changes);
  }
  return logIfSkipped(deps.logger, args, outcome);
}

export function applyLoggedEnvironmentLifecycleEventInTransaction(
  deps: { db: DbTransaction; logger: ServerLogger },
  args: ApplyEnvironmentLifecycleEventArgs,
): ApplyEnvironmentLifecycleEventOutcome {
  return logIfSkipped(
    deps.logger,
    args,
    applyEnvironmentLifecycleEventInTransaction(deps.db, args),
  );
}
