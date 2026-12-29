import type { TerminalSessionStatus } from "@cloudroom/domain";
import { and, asc, eq, getTableColumns, inArray, isNull } from "drizzle-orm";
import type { DbQueryConnection } from "../connection.js";
import { createTerminalSessionId } from "../ids.js";
import { terminalSessions } from "../schema.js";

/** `daemon_session_id` has no use any more: a terminal belongs to its host, not to one connection. */
const { daemonSessionId: _unused, ...columns } =
  getTableColumns(terminalSessions);

export type TerminalRow = Omit<
  typeof terminalSessions.$inferSelect,
  "daemonSessionId"
>;

/** A field left out matches every row, `null` only rows without a value. */
export type TerminalFilter = Partial<
  Pick<
    TerminalRow,
    "environmentId" | "hostId" | "id" | "initialCwd" | "threadId"
  >
> & { status?: TerminalSessionStatus[] };

function matching({ status, ...fields }: TerminalFilter) {
  const names = Object.keys(fields) as (keyof typeof fields)[];
  return and(
    status && inArray(columns.status, status),
    ...names.map((name) => {
      const value = fields[name];
      if (value === undefined) return undefined;
      return value === null ? isNull(columns[name]) : eq(columns[name], value);
    }),
  );
}

export function insertTerminal(
  db: DbQueryConnection,
  values: Omit<
    typeof terminalSessions.$inferInsert,
    "createdAt" | "daemonSessionId" | "id" | "updatedAt"
  >,
): TerminalRow {
  const now = Date.now();
  const id = createTerminalSessionId();
  return db
    .insert(terminalSessions)
    .values({ ...values, id, createdAt: now, updatedAt: now })
    .returning(columns)
    .get();
}

export function findTerminals(
  db: DbQueryConnection,
  filter: TerminalFilter,
): TerminalRow[] {
  return db
    .select(columns)
    .from(terminalSessions)
    .where(matching(filter))
    .orderBy(asc(columns.createdAt), asc(columns.id))
    .all();
}

/** Returns the rows it changed. */
export function updateTerminals(
  db: DbQueryConnection,
  filter: TerminalFilter,
  patch: Partial<TerminalRow>,
): TerminalRow[] {
  return db
    .update(terminalSessions)
    .set({ ...patch, updatedAt: Date.now() })
    .where(matching(filter))
    .returning(columns)
    .all();
}
