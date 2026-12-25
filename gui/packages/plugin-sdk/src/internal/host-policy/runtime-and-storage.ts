import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type {
  PluginHookHandler,
  PluginHookName,
} from "../../backend-contract.js";
import { SETTING_KEY_PATTERN } from "./primitives.js";

export const KV_VALUE_MAX_BYTES = 256 * 1024;

const UNKNOWN_LEGACY_HASH = "legacy-unknown";

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function initializeMigrationTable(db: Database.Database): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS _bb_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, statement_hash TEXT)",
  );
  const cols = db
    .prepare<[], { name: string }>("PRAGMA table_info(_bb_migrations)")
    .all();
  const hasHashColumn = cols.some((entry) => entry.name === "statement_hash");
  if (!hasHashColumn) {
    db.exec("ALTER TABLE _bb_migrations ADD COLUMN statement_hash TEXT");
  }
}

export function runPluginStorageMigrations(
  database: Database.Database,
  statements: string[],
): void {
  initializeMigrationTable(database);

  const history = database
    .prepare<[], { id: number; statement_hash: string | null }>(
      "SELECT id, statement_hash FROM _bb_migrations ORDER BY id",
    )
    .all();
  const recorded = new Map<number, string | null>(
    history.map((row) => [row.id, row.statement_hash]),
  );
  const expectedHashes = statements.map((sql) => sha256Hex(sql));

  for (let index = 0; index < expectedHashes.length; index += 1) {
    const storedHash = recorded.get(index);
    if (
      storedHash !== undefined &&
      storedHash !== null &&
      storedHash !== expectedHashes[index]
    ) {
      throw new Error(
        `migration ${index} does not match the recorded statement; append a new migration instead of changing or reusing an index`,
      );
    }
  }

  const updateLegacy = database.prepare(
    "UPDATE _bb_migrations SET statement_hash = ? WHERE id = ? AND statement_hash IS NULL",
  );
  const recordApplied = database.prepare(
    "INSERT INTO _bb_migrations (id, applied_at, statement_hash) VALUES (?, ?, ?)",
  );

  const applyAll = database.transaction(() => {
    for (const row of history) {
      if (row.statement_hash === null) {
        updateLegacy.run(expectedHashes[row.id] ?? UNKNOWN_LEGACY_HASH, row.id);
      }
    }
    for (let index = 0; index < statements.length; index += 1) {
      if (!recorded.has(index)) {
        database.exec(statements[index]!);
        recordApplied.run(index, Date.now(), expectedHashes[index]);
      }
    }
  });
  applyAll();
}

export function storePluginHook<K extends PluginHookName>(
  records: { [N in PluginHookName]: PluginHookHandler<N> | null },
  hook: K,
  handler: PluginHookHandler<K>,
): void {
  Reflect.set(records, hook, handler);
}

export function pluginHookAlreadyRegisteredMessage(
  hook: PluginHookName,
): string {
  return `a "${hook}" hook handler is already registered by this plugin`;
}

function assertUniqueTaskName(
  kind: "service" | "schedule",
  duplicatePrefix: string,
  name: string,
  existing: readonly { name: string }[],
): void {
  if (typeof name !== "string" || !SETTING_KEY_PATTERN.test(name)) {
    throw new Error(
      `invalid ${kind} name ${JSON.stringify(name)} — use letters, digits, "-" and "_"`,
    );
  }
  if (existing.some((item) => item.name === name)) {
    throw new Error(`${duplicatePrefix} "${name}" is already registered`);
  }
}

export function validateBackgroundServiceRegistration(
  name: string,
  service: { start(signal: AbortSignal): void | Promise<void> },
  existing: readonly { name: string }[],
): { name: string; start: (signal: AbortSignal) => void | Promise<void> } {
  assertUniqueTaskName("service", "background service", name, existing);
  if (typeof service?.start !== "function") {
    throw new Error(
      `background service "${name}" must provide a start(signal) function`,
    );
  }
  return { name, start: service.start.bind(service) };
}

export function validateScheduleRegistration(
  name: string,
  cron: string,
  fn: () => void | Promise<void>,
  existing: readonly { name: string }[],
  parseCron: (cron: string) => void,
): { name: string; cron: string; fn: () => void | Promise<void> } {
  assertUniqueTaskName("schedule", "schedule", name, existing);
  const expression = String(cron);
  try {
    parseCron(expression);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `invalid cron ${JSON.stringify(cron)} for schedule "${name}": ${detail}`,
    );
  }
  if (typeof fn !== "function") {
    throw new Error(`schedule "${name}" must provide a function`);
  }
  return { name, cron: expression, fn };
}
