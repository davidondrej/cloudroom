import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  getPluginSettingsValues,
  setPluginSettingsValues,
  type DbConnection,
} from "@cloudroom/db";
import type {
  PluginSettingDescriptor,
  PluginSettingDescriptors,
  PluginSettingValue,
} from "@cloudroom/plugin-sdk";
import { coerceStoredPluginSettingValue } from "@cloudroom/plugin-sdk/internal/host-policy";
import type { PluginSettingDescriptor as PublicPluginSettingDescriptor } from "@cloudroom/server-contract";
import { deleteSecretFile, writeSecretFile } from "@cloudroom/secret-storage";

export class PluginSettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginSettingsValidationError";
  }
}

export interface PluginSettingsView {
  schema: Record<string, PublicPluginSettingDescriptor>;
  values: Record<string, unknown>;
}

interface SettingsContext {
  db: DbConnection;
  dataDir: string;
  pluginId: string;
  descriptors: PluginSettingDescriptors;
}

export function pluginSecretsDir(dataDir: string, pluginId: string): string {
  return join(dataDir, "plugins", pluginId, "secrets");
}

function resolveSecretPath(
  dataDir: string,
  pluginId: string,
  key: string,
): string {
  return join(pluginSecretsDir(dataDir, pluginId), key);
}

function isSecretDescriptor(descriptor: PluginSettingDescriptor): boolean {
  return descriptor.type === "string" && descriptor.secret === true;
}

function decodeStoredValue(
  descriptor: PluginSettingDescriptor,
  encoded: string | undefined,
): PluginSettingValue | undefined {
  let decoded: unknown;
  if (encoded !== undefined) {
    try {
      decoded = JSON.parse(encoded);
    } catch {
      decoded = undefined;
    }
  }
  return coerceStoredPluginSettingValue(descriptor, decoded);
}

export async function readSecret(
  dataDir: string,
  pluginId: string,
  key: string,
): Promise<string | undefined> {
  try {
    return await readFile(resolveSecretPath(dataDir, pluginId, key), "utf8");
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}

export function readPluginSettingsValuesSync(
  args: Omit<SettingsContext, "dataDir">,
): Record<string, PluginSettingValue | undefined> {
  const persisted = getPluginSettingsValues(args.db, args.pluginId);
  const resolved: Record<string, PluginSettingValue | undefined> = {};

  for (const [key, descriptor] of Object.entries(args.descriptors)) {
    if (isSecretDescriptor(descriptor)) continue;
    resolved[key] = decodeStoredValue(descriptor, persisted[key]);
  }
  return resolved;
}

export async function readPluginSettingsValues(
  args: SettingsContext,
): Promise<Record<string, PluginSettingValue | undefined>> {
  const resolved = readPluginSettingsValuesSync(args);
  for (const [key, descriptor] of Object.entries(args.descriptors)) {
    if (!isSecretDescriptor(descriptor)) continue;
    const secret = await readSecret(args.dataDir, args.pluginId, key);
    resolved[key] = secret ?? descriptor.default;
  }
  return resolved;
}

export async function writePluginSettingsUpdate(
  args: SettingsContext & { values: Record<string, unknown> },
): Promise<void> {
  const dbPatch: Record<string, string | null> = {};
  let hasDbWrites = false;

  for (const [key, nextValue] of Object.entries(args.values)) {
    const descriptor = args.descriptors[key];
    if (!descriptor) continue;

    if (isSecretDescriptor(descriptor)) {
      const filePath = resolveSecretPath(args.dataDir, args.pluginId, key);
      if (nextValue === null) {
        await deleteSecretFile(filePath);
      } else {
        await writeSecretFile(filePath, nextValue as string);
      }
      continue;
    }

    dbPatch[key] = nextValue === null ? null : JSON.stringify(nextValue);
    hasDbWrites = true;
  }

  if (hasDbWrites) {
    setPluginSettingsValues(args.db, args.pluginId, dbPatch);
  }
}

function stripInternalSchema(
  descriptor: PluginSettingDescriptor,
): PublicPluginSettingDescriptor {
  const { experimental_schema: _omitted, ...publicCopy } = descriptor;
  return publicCopy;
}

async function secretFileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function buildPluginSettingsView(
  args: SettingsContext,
): Promise<PluginSettingsView> {
  const current = await readPluginSettingsValues(args);
  const schema: Record<string, PublicPluginSettingDescriptor> = {};
  const values: Record<string, unknown> = {};

  for (const [key, descriptor] of Object.entries(args.descriptors)) {
    schema[key] = stripInternalSchema(descriptor);
    if (isSecretDescriptor(descriptor)) {
      const exists = await secretFileExists(
        resolveSecretPath(args.dataDir, args.pluginId, key),
      );
      values[key] = { set: exists };
    } else if (current[key] !== undefined) {
      values[key] = current[key];
    }
  }

  return { schema, values };
}
