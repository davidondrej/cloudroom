import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { getEnvironment, threads, type DbTransaction } from "@cloudroom/db";

const LIVE_SHARING_STATUSES = ["active", "starting"] as const;

type StopCancellationDisposition = "awaiting_host_cancel" | "ready_to_finalize";

function hasSiblingLiveThread(
  tx: DbTransaction,
  environmentId: string,
  stoppingThreadId: string,
): boolean {
  const peer = tx
    .select({ threadId: threads.id })
    .from(threads)
    .where(
      and(
        eq(threads.environmentId, environmentId),
        isNull(threads.deletedAt),
        isNull(threads.archivedAt),
        inArray(threads.status, [...LIVE_SHARING_STATUSES]),
        ne(threads.id, stoppingThreadId),
      ),
    )
    .limit(1)
    .get();
  return peer !== undefined;
}

export function cancelEnvironmentProvisioningForThreadStopInTransaction(
  deps: { db: DbTransaction },
  args: { environmentId: string; threadId: string },
): StopCancellationDisposition {
  const row = getEnvironment(deps.db, args.environmentId);
  if (row === null || row.status !== "provisioning") {
    return "ready_to_finalize";
  }

  const sharedWithSibling = hasSiblingLiveThread(
    deps.db,
    args.environmentId,
    args.threadId,
  );
  return sharedWithSibling ? "ready_to_finalize" : "awaiting_host_cancel";
}
