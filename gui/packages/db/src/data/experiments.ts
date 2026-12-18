import { inArray } from "drizzle-orm";
import {
  defaultExperiments,
  experimentKeys,
  experimentKeySchema,
  type Experiments,
} from "@cloudroom/domain";
import type { DbConnection } from "../connection.js";
import { systemExperiments } from "../schema.js";

/** Explicit per-flag overrides persisted by the user; omitted flags inherit defaults. */
export function getExperimentOverrides(db: DbConnection): Partial<Experiments> {
  const storedRows = db
    .select({
      key: systemExperiments.key,
      value: systemExperiments.value,
    })
    .from(systemExperiments)
    .where(inArray(systemExperiments.key, [...experimentKeys]))
    .all();

  const overrides: Partial<Experiments> = {};
  for (const row of storedRows) {
    const parsedKey = experimentKeySchema.safeParse(row.key);
    if (parsedKey.success) {
      overrides[parsedKey.data] = row.value;
    }
  }
  return overrides;
}

export function getExperiments(db: DbConnection): Experiments {
  return {
    ...defaultExperiments,
    ...getExperimentOverrides(db),
  };
}

/** Persists only keys present in `changes` so unset keys keep tracking shipped defaults. */
export function setExperiments(
  db: DbConnection,
  changes: Partial<Experiments>,
): void {
  const now = Date.now();
  db.transaction((tx) => {
    for (const key of experimentKeys) {
      const nextValue = changes[key];
      if (nextValue === undefined) continue;
      tx.insert(systemExperiments)
        .values({ key, value: nextValue, updatedAt: now })
        .onConflictDoUpdate({
          target: systemExperiments.key,
          set: { value: nextValue, updatedAt: now },
        })
        .run();
    }
  });
}
