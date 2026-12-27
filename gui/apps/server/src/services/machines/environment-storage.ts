import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { like } from "drizzle-orm";
import { z } from "zod";
import { appSettingsValues, type DbConnection } from "@cloudroom/db";
import { readOrCreateSecretFile } from "@cloudroom/secret-storage";
import {
  machineEnvironmentNameSchema,
  type MachineEnvironmentReplace,
  type MachineEnvironmentSet,
} from "@cloudroom/server-contract";
import { runSerialized } from "../lib/async-deduper.js";

const SETTING_PREFIX = "machineEnvironment:";
const KEY_FILE = "machine-environment-key";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const MIN_BLOB_BYTES = IV_LENGTH + TAG_LENGTH;
const HEX_256_RE = /^[a-f0-9]{64}$/u;

const vaultEntrySchema = z
  .object({
    version: z.literal(1),
    name: machineEnvironmentNameSchema,
    note: z.string().nullable(),
    ciphertext: z.string(),
  })
  .strict();

type VaultEntry = z.infer<typeof vaultEntrySchema>;

const writeQueuesByDb = new WeakMap<DbConnection, Promise<unknown>>();

class MachineEnvVault {
  constructor(private readonly dataDir: string) {}

  async loadKey(allowCreate: boolean): Promise<Buffer> {
    try {
      const hex = allowCreate
        ? await readOrCreateSecretFile({
            dataDir: this.dataDir,
            fileName: KEY_FILE,
            bytes: 32,
            encoding: "hex",
          })
        : (await readFile(join(this.dataDir, KEY_FILE), "utf8")).trim();

      if (!HEX_256_RE.test(hex)) {
        throw new Error("Malformed encryption key");
      }
      return Buffer.from(hex, "hex");
    } catch {
      throw new Error(
        "Machine environment encryption key is unavailable; restore it from backup.",
      );
    }
  }

  encrypt(key: Buffer, spec: MachineEnvironmentSet): VaultEntry {
    const iv = randomBytes(IV_LENGTH);
    const enc = createCipheriv("aes-256-gcm", key, iv);
    enc.setAAD(Buffer.from(spec.name, "utf8"));
    const encrypted = Buffer.concat([
      enc.update(spec.value, "utf8"),
      enc.final(),
    ]);
    const packed = Buffer.concat([iv, enc.getAuthTag(), encrypted]);
    return {
      ciphertext: packed.toString("base64"),
      name: spec.name,
      note: spec.note,
      version: 1,
    };
  }

  async decrypt(entry: VaultEntry): Promise<string> {
    const key = await this.loadKey(false);
    try {
      const raw = Buffer.from(entry.ciphertext, "base64");
      if (raw.length < MIN_BLOB_BYTES) {
        throw new Error("Truncated ciphertext");
      }
      const iv = raw.subarray(0, IV_LENGTH);
      const authTag = raw.subarray(IV_LENGTH, MIN_BLOB_BYTES);
      const data = raw.subarray(MIN_BLOB_BYTES);

      const dec = createDecipheriv("aes-256-gcm", key, iv);
      dec.setAAD(Buffer.from(entry.name, "utf8"));
      dec.setAuthTag(authTag);
      return Buffer.concat([dec.update(data), dec.final()]).toString("utf8");
    } catch {
      throw new Error(
        `Machine environment variable ${entry.name} cannot be decrypted; restore its encryption key or set it again.`,
      );
    }
  }
}

export function decryptMachineEnvironment(
  dataDir: string,
  entry: VaultEntry,
): Promise<string> {
  return new MachineEnvVault(dataDir).decrypt(entry);
}

export function readMachineEnvironment(db: DbConnection): VaultEntry[] {
  const prefixPattern = `${SETTING_PREFIX}%`;
  const rows = db
    .select()
    .from(appSettingsValues)
    .where(like(appSettingsValues.key, prefixPattern))
    .orderBy(appSettingsValues.key)
    .all();

  return rows.map((row) => {
    const parsed = vaultEntrySchema.parse(JSON.parse(row.value));
    if (row.key !== `${SETTING_PREFIX}${parsed.name}`) {
      throw new Error("Invalid machine environment record");
    }
    return parsed;
  });
}

export function replaceMachineEnvironment(
  db: DbConnection,
  dataDir: string,
  payload: MachineEnvironmentReplace,
): Promise<void> {
  return runSerialized(writeQueuesByDb, db, async () => {
    const prior = readMachineEnvironment(db);
    const existingMap = new Map(prior.map((item) => [item.name, item]));
    const needsEncryption = payload.variables.some(
      (entry) => entry.value !== null,
    );
    const vault = new MachineEnvVault(dataDir);
    const key = needsEncryption
      ? await vault.loadKey(prior.length === 0)
      : null;

    const prepared: VaultEntry[] = [];
    for (const variable of payload.variables) {
      if (variable.value === null) {
        const retained = existingMap.get(variable.name);
        if (retained !== undefined) {
          prepared.push({ ...retained, note: variable.note });
        }
        continue;
      }
      if (key === null) {
        throw new Error("Missing machine environment key");
      }
      prepared.push(
        vault.encrypt(key, {
          name: variable.name,
          note: variable.note,
          value: variable.value,
        }),
      );
    }

    const timestamp = Date.now();
    db.transaction((tx) => {
      tx.delete(appSettingsValues)
        .where(like(appSettingsValues.key, `${SETTING_PREFIX}%`))
        .run();
      for (const item of prepared) {
        const settingKey = `${SETTING_PREFIX}${item.name}`;
        const serialized = JSON.stringify(item);
        tx.insert(appSettingsValues)
          .values({ key: settingKey, updatedAt: timestamp, value: serialized })
          .onConflictDoUpdate({
            target: appSettingsValues.key,
            set: { updatedAt: timestamp, value: serialized },
          })
          .run();
      }
    });
  });
}
