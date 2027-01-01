import { eq, inArray } from "drizzle-orm";
import {
  appKeybindingOverridesSchema,
  appSettingsSchema,
  defaultAppSettings,
  type AppKeybindingOverrides,
  type AppSettings,
  type McpScope,
} from "@cloudroom/domain";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import { appSettingsValues } from "../schema.js";

const settingKeySchema = appSettingsSchema.keyof();
const settingKeys = settingKeySchema.options;

const STORE_KEYS = {
  autoUpdateOnByDefault: "autoUpdateOnByDefault",
  keybindings: "keybindingOverrides",
  legacyDiagnostics: "showUnhandledProviderEvents",
  pluginSafeMode: "pluginSafeMode",
  projectSummaries: "projectSummaries",
} as const;

export type ProjectSummaries = Record<
  string,
  { text: string; updatedAt: number }
>;

function safeJsonDecode(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function readSingleSetting(
  db: DbQueryConnection,
  key: string,
): unknown {
  const row = db
    .select({ value: appSettingsValues.value })
    .from(appSettingsValues)
    .where(eq(appSettingsValues.key, key))
    .get();
  return row === undefined ? undefined : safeJsonDecode(row.value);
}

export function upsertSettingValue(
  db: DbQueryConnection,
  key: string,
  value: unknown,
  timestamp: number,
): void {
  const encoded = JSON.stringify(value);
  db.insert(appSettingsValues)
    .values({ key, value: encoded, updatedAt: timestamp })
    .onConflictDoUpdate({
      target: appSettingsValues.key,
      set: { value: encoded, updatedAt: timestamp },
    })
    .run();
}

export function getAppSettings(db: DbQueryConnection): AppSettings {
  const rows = db
    .select({ key: appSettingsValues.key, value: appSettingsValues.value })
    .from(appSettingsValues)
    .where(
      inArray(appSettingsValues.key, [
        ...settingKeys,
        STORE_KEYS.legacyDiagnostics,
      ]),
    )
    .all();

  const merged: Record<string, unknown> = { ...defaultAppSettings };
  let legacyDiagRaw: string | undefined;
  const currentEntries: Array<{ key: string; value: string }> = [];

  for (const row of rows) {
    if (row.key === STORE_KEYS.legacyDiagnostics) {
      legacyDiagRaw = row.value;
    } else {
      currentEntries.push(row);
    }
  }

  if (legacyDiagRaw !== undefined) {
    const parsed = appSettingsSchema.shape.showDiagnosticEvents.safeParse(
      safeJsonDecode(legacyDiagRaw),
    );
    if (parsed.success) {
      merged.showDiagnosticEvents = parsed.data;
    }
  }

  for (const entry of currentEntries) {
    const parsedKey = settingKeySchema.safeParse(entry.key);
    if (!parsedKey.success) continue;
    const parsedValue = appSettingsSchema.shape[parsedKey.data].safeParse(
      safeJsonDecode(entry.value),
    );
    if (parsedValue.success) {
      merged[parsedKey.data] = parsedValue.data;
    }
  }

  return appSettingsSchema.parse(merged);
}

export function setAppSettings(db: DbConnection, settings: AppSettings): void {
  const now = Date.now();
  db.transaction((tx) => {
    for (const key of settingKeys) {
      upsertSettingValue(tx, key, settings[key], now);
    }
    tx.delete(appSettingsValues)
      .where(eq(appSettingsValues.key, STORE_KEYS.legacyDiagnostics))
      .run();
  });
}

/**
 * Auto-update is on by default for Claude Code (ADR 20261230-055500). Runs once per computer, so turning it off later
 * sticks. Off was only the old default until then, also beside another agent that is on.
 */
export function turnOnAutoUpdateOnce(db: DbConnection): void {
  if (readSingleSetting(db, STORE_KEYS.autoUpdateOnByDefault) === true) return;
  const now = Date.now();
  db.transaction((tx) => {
    const on = getAppSettings(tx).providerAutoUpdate;
    if (!on.includes("claude-code")) {
      upsertSettingValue(tx, "providerAutoUpdate", [...on, "claude-code"], now);
    }
    upsertSettingValue(tx, STORE_KEYS.autoUpdateOnByDefault, true, now);
  });
}

export function getAppKeybindingOverrides(
  db: DbConnection,
): AppKeybindingOverrides {
  const row = db
    .select({ value: appSettingsValues.value })
    .from(appSettingsValues)
    .where(eq(appSettingsValues.key, STORE_KEYS.keybindings))
    .get();
  if (!row) {
    return [];
  }
  return appKeybindingOverridesSchema.parse(safeJsonDecode(row.value));
}

export function setAppKeybindingOverrides(
  db: DbConnection,
  overrides: AppKeybindingOverrides,
): void {
  upsertSettingValue(db, STORE_KEYS.keybindings, overrides, Date.now());
}

export function getPluginSafeMode(db: DbConnection): boolean {
  return readSingleSetting(db, STORE_KEYS.pluginSafeMode) === true;
}

export function setPluginSafeMode(db: DbConnection, enabled: boolean): void {
  upsertSettingValue(db, STORE_KEYS.pluginSafeMode, enabled, Date.now());
}

export function getProjectSummaries(db: DbConnection): ProjectSummaries {
  const decoded = readSingleSetting(db, STORE_KEYS.projectSummaries);
  return decoded !== null && typeof decoded === "object"
    ? (decoded as ProjectSummaries)
    : {};
}

export function setProjectSummaries(
  db: DbConnection,
  summaries: ProjectSummaries,
): void {
  upsertSettingValue(db, STORE_KEYS.projectSummaries, summaries, Date.now());
}

/** A project's or thread's MCP servers. Null: a thread follows its project, and a project allows all. */
export function getMcpScope(
  db: DbQueryConnection,
  ownerId: string,
): McpScope | null {
  return (readSingleSetting(db, `mcpScope:${ownerId}`) ?? null) as McpScope | null;
}

export function setMcpScope(
  db: DbQueryConnection,
  ownerId: string,
  scope: McpScope | null,
): void {
  const key = `mcpScope:${ownerId}`;
  if (scope) upsertSettingValue(db, key, scope, Date.now());
  else db.delete(appSettingsValues).where(eq(appSettingsValues.key, key)).run();
}
