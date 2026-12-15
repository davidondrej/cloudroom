import { inArray } from "drizzle-orm";
import {
  defaultExperiments,
  experimentKeys,
  experimentKeySchema,
  type Experiments,
} from "@cloudroom/domain";
import type { DbConnection } from "../connection.js";
import { systemExperiments } from "../schema.js";

export function getExperiments(db: DbConnection): Experiments {
  return { ...defaultExperiments, ...getExperimentOverrides(db) };
}

/** Only the experiments the user explicitly set; every other key follows its shipped default. */
export function getExperimentOverrides(db: DbConnection): Partial<Experiments> {
  const overrides: Partial<Experiments> = {};
  const rows = db
    .select()
    .from(systemExperiments)
    .where(inArray(systemExperiments.key, [...experimentKeys]))
    .all();

  for (const row of rows) {
    const key = experimentKeySchema.safeParse(row.key);
    if (key.success) {
      overrides[key.data] = row.value;
    }
  }

  return overrides;
}

/** Writes only the keys in `changes`, so a key left out keeps following its default (#4567). */
export function setExperiments(
  db: DbConnection,
  changes: Partial<Experiments>,
): void {
  const updatedAt = Date.now();
  db.transaction((transaction) => {
    for (const key of experimentKeys) {
      const value = changes[key];
      if (value === undefined) continue;
      transaction
        .insert(systemExperiments)
        .values({ key, value, updatedAt })
        .onConflictDoUpdate({
          target: systemExperiments.key,
          set: { value, updatedAt },
        })
        .run();
    }
  });
}
