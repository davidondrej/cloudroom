import { and, count, sql, type SQL } from "drizzle-orm";
import type {
  SelectedFields,
  SelectedFieldsFlat,
  SQLiteColumn,
  SQLiteTable,
  SQLiteUpdateSetSource,
} from "drizzle-orm/sqlite-core";
import type { DbQueryConnection } from "../connection.js";

export type OrderExpr = SQL | SQLiteColumn;
export type FilterPart = SQL | undefined | null | false;

/** Combine optional Drizzle filter expressions, dropping empty slots. */
export function allOf(...parts: FilterPart[]): SQL | undefined {
  const active = parts.filter((part): part is SQL => Boolean(part));
  if (active.length === 0) {
    return undefined;
  }
  return active.length === 1 ? active[0] : and(...active);
}

/** Copy defined fields from `source` onto `target`. */
export function assignDefined<
  TTarget extends Record<string, unknown>,
  TSource extends object,
  TKey extends keyof TTarget & keyof TSource,
>(target: TTarget, source: TSource, keys: readonly TKey[]): TTarget {
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined) {
      target[key] = value as TTarget[TKey];
    }
  }
  return target;
}

export interface QueryRowsOptions {
  limit?: number;
  offset?: number;
  orderBy?: readonly OrderExpr[];
  where?: SQL | undefined;
}

export function findOneRow<TTable extends SQLiteTable>(
  db: DbQueryConnection,
  table: TTable,
  where: SQL | undefined,
  orderBy?: readonly OrderExpr[],
): TTable["$inferSelect"] | null {
  let query = db.select().from(table as SQLiteTable).where(where).$dynamic();
  if (orderBy && orderBy.length > 0) {
    query = query.orderBy(...orderBy).limit(1);
  }
  return (query.get() as TTable["$inferSelect"] | undefined) ?? null;
}

export function findManyRows<TTable extends SQLiteTable>(
  db: DbQueryConnection,
  table: TTable,
  options: QueryRowsOptions = {},
): TTable["$inferSelect"][] {
  let query = db.select().from(table as SQLiteTable).$dynamic();
  if (options.where !== undefined) {
    query = query.where(options.where);
  }
  if (options.orderBy && options.orderBy.length > 0) {
    query = query.orderBy(...options.orderBy);
  }
  if (options.limit !== undefined) {
    query = query.limit(options.limit);
  }
  if (options.offset !== undefined) {
    query = query.offset(options.offset);
  }
  return query.all() as TTable["$inferSelect"][];
}

export function findProjectedOne<TResult>(
  db: DbQueryConnection,
  table: SQLiteTable,
  fields: SelectedFields,
  where: SQL | undefined,
  orderBy?: readonly OrderExpr[],
): TResult | null {
  let query = db.select(fields).from(table).where(where).$dynamic();
  if (orderBy && orderBy.length > 0) {
    query = query.orderBy(...orderBy).limit(1);
  }
  return (query.get() as TResult | undefined) ?? null;
}

export function findProjectedMany<TResult>(
  db: DbQueryConnection,
  table: SQLiteTable,
  fields: SelectedFields,
  options: QueryRowsOptions = {},
): TResult[] {
  let query = db.select(fields).from(table).$dynamic();
  if (options.where !== undefined) {
    query = query.where(options.where);
  }
  if (options.orderBy && options.orderBy.length > 0) {
    query = query.orderBy(...options.orderBy);
  }
  if (options.limit !== undefined) {
    query = query.limit(options.limit);
  }
  if (options.offset !== undefined) {
    query = query.offset(options.offset);
  }
  return query.all() as TResult[];
}

export function rowExists<TTable extends SQLiteTable>(
  db: DbQueryConnection,
  table: TTable,
  where: SQL | undefined,
): boolean {
  return (
    db
      .select({ hit: sql<number>`1` })
      .from(table as SQLiteTable)
      .where(where)
      .limit(1)
      .get() !== undefined
  );
}

export function countRows<TTable extends SQLiteTable>(
  db: DbQueryConnection,
  table: TTable,
  where?: SQL | undefined,
): number {
  let query = db
    .select({ total: count() })
    .from(table as SQLiteTable)
    .$dynamic();
  if (where !== undefined) {
    query = query.where(where);
  }
  return query.get()?.total ?? 0;
}

export function insertOneRow<TTable extends SQLiteTable>(
  db: DbQueryConnection,
  table: TTable,
  values: TTable["$inferInsert"],
): TTable["$inferSelect"] {
  return db
    .insert(table)
    .values(values)
    .returning()
    .get() as TTable["$inferSelect"];
}

export function updateOneRow<TTable extends SQLiteTable>(
  db: DbQueryConnection,
  table: TTable,
  where: SQL | undefined,
  patch: SQLiteUpdateSetSource<TTable>,
): TTable["$inferSelect"] | null {
  return (
    (db
      .update(table)
      .set(patch)
      .where(where)
      .returning()
      .get() as TTable["$inferSelect"] | undefined) ?? null
  );
}

export function updateManyRows<TTable extends SQLiteTable>(
  db: DbQueryConnection,
  table: TTable,
  where: SQL | undefined,
  patch: SQLiteUpdateSetSource<TTable>,
): number {
  return db.update(table).set(patch).where(where).run().changes;
}

export function updateManyRowsReturning<TTable extends SQLiteTable>(
  db: DbQueryConnection,
  table: TTable,
  where: SQL | undefined,
  patch: SQLiteUpdateSetSource<TTable>,
): TTable["$inferSelect"][] {
  return db
    .update(table)
    .set(patch)
    .where(where)
    .returning()
    .all() as TTable["$inferSelect"][];
}

export function deleteWhere<TTable extends SQLiteTable>(
  db: DbQueryConnection,
  table: TTable,
  where: SQL | undefined,
): number {
  return db.delete(table).where(where).run().changes;
}

export function deleteWhereReturning<TTable extends SQLiteTable>(
  db: DbQueryConnection,
  table: TTable,
  where: SQL | undefined,
): TTable["$inferSelect"][] {
  return db
    .delete(table)
    .where(where)
    .returning()
    .all() as TTable["$inferSelect"][];
}

export function insertRow<TTable extends SQLiteTable>(
  db: DbQueryConnection,
  table: TTable,
  values: TTable["$inferInsert"],
): void {
  db.insert(table).values(values).run();
}

export function insertOneRowProjected<TTable extends SQLiteTable, TResult>(
  db: DbQueryConnection,
  table: TTable,
  values: TTable["$inferInsert"],
  fields: SelectedFieldsFlat,
): TResult {
  return db
    .insert(table)
    .values(values)
    .returning(fields)
    .get() as TResult;
}

export function upsertRow<TTable extends SQLiteTable>(
  db: DbQueryConnection,
  table: TTable,
  args: {
    set: SQLiteUpdateSetSource<TTable>;
    target: SQLiteColumn | SQLiteColumn[];
    values: TTable["$inferInsert"];
  },
): void {
  db.insert(table)
    .values(args.values)
    .onConflictDoUpdate({
      target: args.target,
      set: args.set,
    })
    .run();
}

export function upsertRowReturning<TTable extends SQLiteTable, TResult = TTable["$inferSelect"]>(
  db: DbQueryConnection,
  table: TTable,
  args: {
    fields?: SelectedFieldsFlat;
    set: SQLiteUpdateSetSource<TTable>;
    target: SQLiteColumn | SQLiteColumn[];
    values: TTable["$inferInsert"];
  },
): TResult {
  const base = db
    .insert(table)
    .values(args.values)
    .onConflictDoUpdate({
      target: args.target,
      set: args.set,
    });
  return (args.fields ? base.returning(args.fields).get() : base.returning().get()) as TResult;
}
