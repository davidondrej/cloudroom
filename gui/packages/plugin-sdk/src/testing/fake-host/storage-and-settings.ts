import { join } from "node:path";
import Database from "better-sqlite3";
import type {
  PluginKvStorage,
  PluginSettingDescriptors,
  PluginSettingValue,
  PluginSettings,
  PluginSettingsValues,
  PluginStorage,
} from "@cloudroom/plugin-sdk";
import {
  KV_VALUE_MAX_BYTES,
  coerceStoredPluginSettingValue,
  registerSettingDescriptors,
  runPluginStorageMigrations,
  validateSettingsUpdate,
} from "../../internal/host-policy.js";
import { formatError, type FakeHostState } from "./state.js";

function readEffectiveSettings(
  descriptors: PluginSettingDescriptors,
  stored: ReadonlyMap<string, PluginSettingValue>,
): Record<string, PluginSettingValue | undefined> {
  const effective: Record<string, PluginSettingValue | undefined> = {};
  for (const [key, descriptor] of Object.entries(descriptors)) {
    effective[key] = coerceStoredPluginSettingValue(
      descriptor,
      stored.get(key),
    );
  }
  return effective;
}

export function buildStorageApi(state: FakeHostState): PluginStorage {
  const kv: PluginKvStorage = {
    async get(key) {
      state.assertLive();
      const raw = state.persistent.kvRows.get(key);
      return raw === undefined ? undefined : JSON.parse(raw);
    },
    async set(key, value) {
      state.assertLive();
      const encoded = JSON.stringify(value);
      if (encoded === undefined) {
        throw new Error(`kv value for "${key}" is not JSON-serializable`);
      }
      const byteLength = Buffer.byteLength(encoded, "utf8");
      if (byteLength > KV_VALUE_MAX_BYTES) {
        throw new Error(
          `kv value for "${key}" is ${byteLength} bytes; the limit is ${KV_VALUE_MAX_BYTES} (256KB). ` +
            `Store large data in storage.database() instead.`,
        );
      }
      state.persistent.kvRows.set(key, encoded);
    },
    async delete(key) {
      state.assertLive();
      state.persistent.kvRows.delete(key);
    },
    async list(prefix) {
      state.assertLive();
      const keys = [...state.persistent.kvRows.keys()];
      const filtered =
        prefix === undefined
          ? keys
          : keys.filter((key) => key.startsWith(prefix));
      return filtered.sort();
    },
  };

  return {
    kv,
    database() {
      state.assertLive();
      if (!state.databaseHandle?.open) {
        state.databaseHandle = new Database(
          join(state.persistent.storageRoot, "data.db"),
        );
        state.databaseHandle.pragma("busy_timeout = 5000");
      }
      return state.databaseHandle;
    },
    migrate(database, statements) {
      state.assertLive();
      runPluginStorageMigrations(database, statements);
    },
  };
}

export async function applySettingsUpdate(
  state: FakeHostState,
  values: Record<string, unknown>,
): Promise<void> {
  const errors = validateSettingsUpdate(state.settingsDescriptors, values);
  if (errors.length > 0) {
    throw new Error(errors.join("; "));
  }
  const stored = state.persistent.storedSettings;
  const previous = readEffectiveSettings(state.settingsDescriptors, stored);
  for (const [key, value] of Object.entries(values)) {
    if (value === null) {
      stored.delete(key);
    } else if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      stored.set(key, value);
    } else {
      throw new Error(`setting "${key}" has an unsupported value`);
    }
  }
  const current = readEffectiveSettings(state.settingsDescriptors, stored);
  if (JSON.stringify(current) === JSON.stringify(previous)) return;

  for (const listener of state.settingsListeners) {
    try {
      listener(current, previous);
    } catch (error) {
      state.emitLog(
        "warn",
        `settings onChange listener failed: ${formatError(error)}`,
      );
    }
  }
}

export function buildSettingsApi(state: FakeHostState): PluginSettings {
  return {
    define(descriptors) {
      state.assertLive();
      const validated = registerSettingDescriptors(
        state.settingsDescriptors,
        descriptors as Record<string, unknown>,
      );
      type Values = PluginSettingsValues<typeof descriptors>;
      return {
        async get() {
          state.assertLive();
          return readEffectiveSettings(
            validated,
            state.persistent.storedSettings,
          ) as Values;
        },
        async experimental_set(values) {
          state.assertLive();
          const patch: Record<string, unknown> = { ...values };
          const errors = validateSettingsUpdate(validated, patch);
          if (errors.length > 0) {
            throw new Error(errors.join("; "));
          }
          await applySettingsUpdate(state, patch);
          return readEffectiveSettings(
            validated,
            state.persistent.storedSettings,
          ) as Values;
        },
        onChange(listener) {
          state.assertLive();
          state.settingsListeners.push(
            listener as (typeof state.settingsListeners)[number],
          );
        },
      };
    },
  };
}
