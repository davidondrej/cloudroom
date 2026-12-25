export const SQLITE_MAX_VARIABLE_NUMBER = 32_766;

export interface QueryInSqliteVariableBatchesArgs<TValue, TRow> {
  dedupeKey: (value: TValue) => string;
  fixedVariableCount: number;
  maximumValueCount?: number;
  queryBatch: (values: readonly TValue[]) => readonly TRow[];
  values: readonly TValue[];
  variableCountPerValue: number;
}

export function queryInSqliteVariableBatches<TValue, TRow>(
  args: QueryInSqliteVariableBatchesArgs<TValue, TRow>,
): TRow[] {
  const uniqueValues = new Map<string, TValue>();
  for (const item of args.values) {
    uniqueValues.set(args.dedupeKey(item), item);
  }
  const deduplicated = [...uniqueValues.values()];
  if (deduplicated.length === 0) {
    return [];
  }

  const maxByVariables = Math.floor(
    (SQLITE_MAX_VARIABLE_NUMBER - args.fixedVariableCount) /
      args.variableCountPerValue,
  );
  const chunkLimit =
    args.maximumValueCount === undefined
      ? maxByVariables
      : Math.min(maxByVariables, args.maximumValueCount);
  if (chunkLimit < 1) {
    throw new Error("The fixed SQL variables exceed the SQLite limit");
  }

  const collected: TRow[] = [];
  for (let start = 0; start < deduplicated.length; start += chunkLimit) {
    const slice = deduplicated.slice(start, start + chunkLimit);
    collected.push(...args.queryBatch(slice));
  }
  return collected;
}
