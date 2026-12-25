import { desc, eq, inArray, type SQL } from "drizzle-orm";
import type { PendingInteractionStatus } from "@cloudroom/domain";
import type { DbConnection, DbTransaction } from "../connection.js";
import { createPendingInteractionId } from "../ids.js";
import { pendingInteractions } from "../schema.js";
import { queryInSqliteVariableBatches } from "./sqlite-batches.js";
import {
  allOf,
  findManyRows,
  findOneRow,
  insertOneRow,
  updateManyRowsReturning,
  updateOneRow,
} from "./table-ops.js";

type InteractionDb = DbConnection | DbTransaction;

const OPEN_STATUSES: PendingInteractionStatus[] = ["pending", "resolving"];
const MAX_INTERRUPT_BATCH_SIZE = 900;

export type PendingInteractionRow = typeof pendingInteractions.$inferSelect;

interface PendingInteractionCommonInput {
  expiresAt?: number | null;
  payload: string;
  threadId: string;
}

export type CreatePendingInteractionInput =
  | (PendingInteractionCommonInput & {
      originKind?: "provider";
      providerId: string;
      providerRequestId: string;
      providerThreadId: string;
      turnId: string;
    })
  | (PendingInteractionCommonInput & {
      originKind: "plugin";
      pluginId: string;
      rendererId: string;
      turnId: string | null;
    });

export interface PendingInteractionProviderRequestIdentity {
  providerId: string;
  providerRequestId: string;
  providerThreadId: string;
}

export interface ListPendingInteractionsArgs {
  limit?: number;
  statuses?: readonly PendingInteractionStatus[];
  threadId: string;
}

export interface SetPendingInteractionTerminalStateArgs {
  allowedCurrentStatuses?: readonly PendingInteractionStatus[];
  id: string;
  resolution: string | null;
  resolvedAt?: number;
  status: "interrupted" | "resolved";
  statusReason: string | null;
}

export interface SetPendingInteractionResolvingArgs {
  id: string;
  resolution: string;
}

export interface InterruptPendingInteractionsForThreadsArgs {
  providerId: string;
  providerRequestId?: string;
  resolvedAt?: number;
  statusReason: string;
  threadIds: readonly string[];
}

export interface InterruptPendingInteractionsForThreadIdsArgs {
  resolvedAt?: number;
  statusReason: string;
  threadIds: readonly string[];
}

export interface InterruptPendingInteractionsForPluginArgs {
  pluginId: string;
  resolvedAt?: number;
  statusReason: string;
}

function finalizeInteraction(
  db: InteractionDb,
  args: SetPendingInteractionTerminalStateArgs,
): PendingInteractionRow | null {
  const now = Date.now();
  return updateOneRow(
    db,
    pendingInteractions,
    allOf(
      eq(pendingInteractions.id, args.id),
      args.allowedCurrentStatuses
        ? inArray(pendingInteractions.status, [...args.allowedCurrentStatuses])
        : undefined,
    ),
    {
      status: args.status,
      resolution: args.resolution,
      statusReason: args.statusReason,
      resolvedAt: args.resolvedAt ?? now,
      updatedAt: now,
    },
  );
}

function interruptThreadBatches(
  db: InteractionDb,
  args: {
    extraFilters: SQL[];
    resolvedAt?: number;
    statusReason: string;
    threadIds: readonly string[];
  },
): PendingInteractionRow[] {
  const now = Date.now();
  const patch = {
    status: "interrupted" as const,
    statusReason: args.statusReason,
    resolvedAt: args.resolvedAt ?? now,
    updatedAt: now,
  };
  return queryInSqliteVariableBatches({
    values: args.threadIds,
    dedupeKey: (id) => id,
    fixedVariableCount: 6 + args.extraFilters.length,
    variableCountPerValue: 1,
    maximumValueCount: MAX_INTERRUPT_BATCH_SIZE,
    queryBatch: (batch) =>
      updateManyRowsReturning(
        db,
        pendingInteractions,
        allOf(
          ...args.extraFilters,
          inArray(pendingInteractions.threadId, [...batch]),
          inArray(pendingInteractions.status, OPEN_STATUSES),
        ),
        patch,
      ),
  });
}

export function createPendingInteraction(
  db: InteractionDb,
  input: CreatePendingInteractionInput,
): PendingInteractionRow {
  const now = Date.now();
  const originFields =
    input.originKind === "plugin"
      ? {
          originKind: "plugin" as const,
          providerId: null,
          providerThreadId: null,
          providerRequestId: null,
          pluginId: input.pluginId,
          rendererId: input.rendererId,
        }
      : {
          originKind: "provider" as const,
          providerId: input.providerId,
          providerThreadId: input.providerThreadId,
          providerRequestId: input.providerRequestId,
          pluginId: null,
          rendererId: null,
        };

  return insertOneRow(db, pendingInteractions, {
    id: createPendingInteractionId(),
    threadId: input.threadId,
    turnId: input.turnId,
    ...originFields,
    status: "pending",
    payload: input.payload,
    resolution: null,
    statusReason: null,
    createdAt: now,
    expiresAt: input.expiresAt ?? null,
    resolvedAt: null,
    updatedAt: now,
  });
}

export function getPendingInteraction(
  db: InteractionDb,
  id: string,
): PendingInteractionRow | null {
  return findOneRow(db, pendingInteractions, eq(pendingInteractions.id, id));
}

export function getPendingInteractionByProviderRequest(
  db: InteractionDb,
  args: PendingInteractionProviderRequestIdentity,
): PendingInteractionRow | null {
  return findOneRow(
    db,
    pendingInteractions,
    allOf(
      eq(pendingInteractions.originKind, "provider"),
      eq(pendingInteractions.providerId, args.providerId),
      eq(pendingInteractions.providerThreadId, args.providerThreadId),
      eq(pendingInteractions.providerRequestId, args.providerRequestId),
    ),
  );
}

export function listActivePluginPendingInteractions(
  db: InteractionDb,
): PendingInteractionRow[] {
  return findManyRows(db, pendingInteractions, {
    where: allOf(
      eq(pendingInteractions.originKind, "plugin"),
      inArray(pendingInteractions.status, OPEN_STATUSES),
    ),
    orderBy: [desc(pendingInteractions.createdAt)],
  });
}

export function getActivePendingInteractionForThread(
  db: InteractionDb,
  threadId: string,
): PendingInteractionRow | null {
  return findOneRow(
    db,
    pendingInteractions,
    allOf(
      eq(pendingInteractions.threadId, threadId),
      inArray(pendingInteractions.status, OPEN_STATUSES),
    ),
    [desc(pendingInteractions.createdAt)],
  );
}

export function listPendingInteractionsByThread(
  db: InteractionDb,
  args: ListPendingInteractionsArgs,
): PendingInteractionRow[] {
  return findManyRows(db, pendingInteractions, {
    where: allOf(
      eq(pendingInteractions.threadId, args.threadId),
      args.statuses && args.statuses.length > 0
        ? inArray(pendingInteractions.status, [...args.statuses])
        : undefined,
    ),
    orderBy: [desc(pendingInteractions.createdAt)],
    limit: args.limit || undefined,
  });
}

export function setPendingInteractionResolved(
  db: InteractionDb,
  args: { id: string; resolution: string },
): PendingInteractionRow | null {
  return finalizeInteraction(db, {
    id: args.id,
    allowedCurrentStatuses: OPEN_STATUSES,
    resolution: args.resolution,
    status: "resolved",
    statusReason: null,
  });
}

export function setPendingInteractionResolving(
  db: InteractionDb,
  args: SetPendingInteractionResolvingArgs,
): PendingInteractionRow | null {
  return updateOneRow(
    db,
    pendingInteractions,
    allOf(
      eq(pendingInteractions.id, args.id),
      eq(pendingInteractions.status, "pending"),
    ),
    {
      status: "resolving",
      resolution: args.resolution,
      statusReason: null,
      updatedAt: Date.now(),
    },
  );
}

export function setPendingInteractionInterrupted(
  db: InteractionDb,
  args: { id: string; statusReason: string },
): PendingInteractionRow | null {
  return finalizeInteraction(db, {
    id: args.id,
    allowedCurrentStatuses: OPEN_STATUSES,
    resolution: null,
    status: "interrupted",
    statusReason: args.statusReason,
  });
}

export function interruptPendingInteractionsForThreads(
  db: InteractionDb,
  args: InterruptPendingInteractionsForThreadsArgs,
): PendingInteractionRow[] {
  const extraFilters: SQL[] = [
    eq(pendingInteractions.originKind, "provider"),
    eq(pendingInteractions.providerId, args.providerId),
  ];
  if (args.providerRequestId !== undefined) {
    extraFilters.push(
      eq(pendingInteractions.providerRequestId, args.providerRequestId),
    );
  }
  return interruptThreadBatches(db, {
    extraFilters,
    resolvedAt: args.resolvedAt,
    statusReason: args.statusReason,
    threadIds: args.threadIds,
  });
}

export function interruptPendingInteractionsForPlugin(
  db: InteractionDb,
  args: InterruptPendingInteractionsForPluginArgs,
): PendingInteractionRow[] {
  const now = Date.now();
  return updateManyRowsReturning(
    db,
    pendingInteractions,
    allOf(
      eq(pendingInteractions.originKind, "plugin"),
      eq(pendingInteractions.pluginId, args.pluginId),
      inArray(pendingInteractions.status, OPEN_STATUSES),
    ),
    {
      status: "interrupted",
      statusReason: args.statusReason,
      resolvedAt: args.resolvedAt ?? now,
      updatedAt: now,
    },
  );
}

export function interruptPendingInteractionsForThreadIds(
  db: InteractionDb,
  args: InterruptPendingInteractionsForThreadIdsArgs,
): PendingInteractionRow[] {
  return interruptThreadBatches(db, {
    extraFilters: [],
    resolvedAt: args.resolvedAt,
    statusReason: args.statusReason,
    threadIds: args.threadIds,
  });
}
