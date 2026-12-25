import { asc, eq, inArray, isNull, type SQL } from "drizzle-orm";
import type {
  TerminalSessionCloseReason,
  TerminalSessionStatus,
} from "@cloudroom/domain";
import type { DbQueryConnection } from "../connection.js";
import { createTerminalSessionId } from "../ids.js";
import { terminalSessions } from "../schema.js";
import {
  allOf,
  findManyRows,
  findOneRow,
  insertOneRow,
  updateManyRowsReturning,
  updateOneRow,
  type FilterPart,
} from "./table-ops.js";

export type TerminalSessionRow = typeof terminalSessions.$inferSelect;

export interface CreateTerminalSessionInput {
  cols: number;
  daemonSessionId: string | null;
  environmentId: string | null;
  hostId: string;
  initialCwd: string;
  now?: number;
  rows: number;
  status: TerminalSessionStatus;
  threadId: string | null;
  title: string;
}

interface StatusFilter {
  statuses?: readonly TerminalSessionStatus[];
}

export type TerminalSessionScope = StatusFilter &
  (
    | { kind: "all" }
    | { daemonSessionId: string; kind: "daemon"; terminalId?: string }
    | { environmentId: string; kind: "environment" }
    | { hostId: string; kind: "host" }
    | { kind: "terminal"; terminalId: string }
    | { kind: "thread"; terminalId?: string; threadId: string }
    | {
        environmentId: string;
        kind: "threadless-environment";
        terminalId?: string;
      }
  );

export type TerminalSessionSingleScope = StatusFilter &
  (
    | { daemonSessionId: string; kind: "daemon"; terminalId: string }
    | { kind: "terminal"; terminalId: string }
    | { kind: "thread"; terminalId: string; threadId: string }
    | {
        environmentId: string;
        kind: "threadless-environment";
        terminalId: string;
      }
  );

export type TerminalSessionMutation =
  | { kind: "disconnect" }
  | {
      closeReason: TerminalSessionCloseReason;
      exitCode?: number | null;
      kind: "exit";
    }
  | {
      cols: number;
      daemonSessionId: string;
      initialCwd: string;
      kind: "running";
      rows: number;
      title: string;
    }
  | { cols: number; kind: "size"; rows: number }
  | { kind: "title"; title: string }
  | { kind: "user-input" };

export interface ListTerminalSessionsArgs {
  scope: TerminalSessionScope;
  visible: boolean;
}

export interface UpdateTerminalSessionArgs {
  now?: number;
  scope: TerminalSessionSingleScope;
  update: TerminalSessionMutation;
}

export interface UpdateTerminalSessionsArgs {
  now?: number;
  scope: TerminalSessionScope;
  update: TerminalSessionMutation;
}

const LIVE_STATUSES: TerminalSessionStatus[] = [
  "starting",
  "running",
  "disconnected",
];

function scopePredicate(
  scope: TerminalSessionScope,
  extra?: SQL,
): SQL | undefined {
  const filters: FilterPart[] = [];
  if (scope.kind === "daemon") {
    filters.push(
      eq(terminalSessions.daemonSessionId, scope.daemonSessionId),
      scope.terminalId ? eq(terminalSessions.id, scope.terminalId) : undefined,
    );
  } else if (scope.kind === "environment") {
    filters.push(eq(terminalSessions.environmentId, scope.environmentId));
  } else if (scope.kind === "host") {
    filters.push(eq(terminalSessions.hostId, scope.hostId));
  } else if (scope.kind === "terminal") {
    filters.push(eq(terminalSessions.id, scope.terminalId));
  } else if (scope.kind === "thread") {
    filters.push(
      eq(terminalSessions.threadId, scope.threadId),
      scope.terminalId ? eq(terminalSessions.id, scope.terminalId) : undefined,
    );
  } else if (scope.kind === "threadless-environment") {
    filters.push(
      eq(terminalSessions.environmentId, scope.environmentId),
      isNull(terminalSessions.threadId),
      scope.terminalId ? eq(terminalSessions.id, scope.terminalId) : undefined,
    );
  }

  if (scope.statuses) {
    filters.push(inArray(terminalSessions.status, [...scope.statuses]));
  }
  filters.push(extra);
  return allOf(...filters);
}

function mutationPatch(
  mutation: TerminalSessionMutation,
  updatedAt: number,
): Partial<typeof terminalSessions.$inferInsert> {
  switch (mutation.kind) {
    case "disconnect":
      return { daemonSessionId: null, status: "disconnected", updatedAt };
    case "exit":
      return {
        closeReason: mutation.closeReason,
        daemonSessionId: null,
        status: "exited",
        updatedAt,
        ...(mutation.exitCode !== undefined
          ? { exitCode: mutation.exitCode }
          : {}),
      };
    case "running":
      return {
        closeReason: null,
        cols: mutation.cols,
        daemonSessionId: mutation.daemonSessionId,
        exitCode: null,
        initialCwd: mutation.initialCwd,
        rows: mutation.rows,
        status: "running",
        title: mutation.title,
        updatedAt,
      };
    case "size":
      return { cols: mutation.cols, rows: mutation.rows, updatedAt };
    case "title":
      return { title: mutation.title, updatedAt };
    case "user-input":
      return { lastUserInputAt: updatedAt, updatedAt };
  }
}

function mutationExtraFilter(
  mutation: TerminalSessionMutation,
): SQL | undefined {
  return mutation.kind === "user-input"
    ? isNull(terminalSessions.lastUserInputAt)
    : undefined;
}

export function createTerminalSession(
  db: DbQueryConnection,
  input: CreateTerminalSessionInput,
): TerminalSessionRow {
  const now = input.now ?? Date.now();
  return insertOneRow(db, terminalSessions, {
    id: createTerminalSessionId(),
    threadId: input.threadId,
    environmentId: input.environmentId,
    hostId: input.hostId,
    daemonSessionId: input.daemonSessionId,
    title: input.title,
    initialCwd: input.initialCwd,
    cols: input.cols,
    rows: input.rows,
    status: input.status,
    exitCode: null,
    closeReason: null,
    createdAt: now,
    updatedAt: now,
    lastUserInputAt: null,
  });
}

export function listTerminalSessions(
  db: DbQueryConnection,
  args: ListTerminalSessionsArgs,
): TerminalSessionRow[] {
  const visibleOnly = args.visible
    ? inArray(terminalSessions.status, LIVE_STATUSES)
    : undefined;
  return findManyRows(db, terminalSessions, {
    where: scopePredicate(args.scope, visibleOnly),
    orderBy: [asc(terminalSessions.createdAt), asc(terminalSessions.id)],
  });
}

export function getTerminalSession(
  db: DbQueryConnection,
  scope: TerminalSessionSingleScope,
): TerminalSessionRow | null {
  return findOneRow(db, terminalSessions, scopePredicate(scope));
}

export function updateTerminalSession(
  db: DbQueryConnection,
  args: UpdateTerminalSessionArgs,
): TerminalSessionRow | null {
  const now = args.now ?? Date.now();
  return updateOneRow(
    db,
    terminalSessions,
    scopePredicate(args.scope, mutationExtraFilter(args.update)),
    mutationPatch(args.update, now),
  );
}

export function updateTerminalSessions(
  db: DbQueryConnection,
  args: UpdateTerminalSessionsArgs,
): TerminalSessionRow[] {
  const now = args.now ?? Date.now();
  return updateManyRowsReturning(
    db,
    terminalSessions,
    scopePredicate(args.scope, mutationExtraFilter(args.update)),
    mutationPatch(args.update, now),
  );
}
