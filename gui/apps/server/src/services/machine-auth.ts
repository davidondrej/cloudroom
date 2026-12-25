import { createHash, randomBytes, randomInt } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, lt, ne, sql } from "drizzle-orm";
import {
  authApiKeys,
  authUsers,
  type DbConnection,
  type DbTransaction,
} from "@cloudroom/db";
import { z } from "zod";
import type { ServerLogger } from "../types.js";
import { runSerialized } from "./lib/async-deduper.js";

export const DAEMON_ENROLL_CONFIG_ID = "daemon-enroll";
export const DAEMON_HOST_CONFIG_ID = "daemon-host";
const DAEMON_ENROLL_PREFIX = "bbde_";
const DAEMON_HOST_PREFIX = "bbdh_";
const ENROLL_KEY_TTL_MS = 60 * 15 * 1_000;
const KEY_RANDOM_LENGTH = 64;
const KEY_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const MAX_TOKEN_LENGTH = 512;
const MACHINE_AUTH_SYSTEM_USER_ID = "bb-machine-auth-system-user";
const MACHINE_AUTH_SYSTEM_USER_EMAIL = "machine-auth@bb.internal";
const MACHINE_AUTH_SYSTEM_USER_NAME = "Machine Auth System";

type MachineAuthDb = DbConnection | DbTransaction;

const enrollSourceSchema = z.enum(["loopback", "public-multi-machine"]);

const machineCredentialMetadataSchema = z.union([
  z
    .object({
      hostId: z.string().min(1),
      enrollSource: enrollSourceSchema.optional(),
    })
    .strict(),
  z
    .object({
      hostId: z.string().min(1),
      hostType: z.literal("persistent"),
      enrollSource: enrollSourceSchema.optional(),
    })
    .strict()
    .transform(({ hostId, enrollSource }) => ({
      hostId,
      ...(enrollSource === undefined ? {} : { enrollSource }),
    })),
]);

type MachineCredentialMetadata = z.infer<
  typeof machineCredentialMetadataSchema
>;

export interface EnrollHostArgs {
  hostId: string;
  token: string;
  onEnrolled?: (tx: DbTransaction, metadata: MachineCredentialMetadata) => void;
}

export interface EnrollHostResult {
  hostKey: string;
  metadata: MachineCredentialMetadata;
}

export interface MachineAuthService {
  ensureReady(): Promise<void>;
  enrollHost(args: EnrollHostArgs): Promise<EnrollHostResult | null>;
  issueDaemonHostKey(args: { hostId: string }): Promise<string>;
  issueHostEnrollKey(args: {
    hostId: string;
    enrollSource: "loopback" | "public-multi-machine";
  }): Promise<{ expiresAt: number; key: string }>;
  pruneExpiredKeys(): Promise<void>;
  revokeHostAuthKeys(args: { hostId: string }): Promise<void>;
  revokeHostEnrollKeys(args: { hostId: string }): Promise<void>;
  verifyDaemonHostKey(
    token: string,
  ): Promise<{ keyId: string; metadata: MachineCredentialMetadata } | null>;
}

export function hashMachineAuthKey(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("base64url");
}

export function metadataHasHostId(hostId: string) {
  return sql`(CASE WHEN json_valid(${authApiKeys.metadata}) THEN
    CASE
      WHEN json_type(${authApiKeys.metadata}) = 'object'
        THEN json_extract(${authApiKeys.metadata}, '$.hostId')
      WHEN json_type(${authApiKeys.metadata}) = 'text'
        THEN CASE WHEN json_valid(json_extract(${authApiKeys.metadata}, '$'))
          AND json_type(json_extract(${authApiKeys.metadata}, '$')) = 'object'
          THEN json_extract(json_extract(${authApiKeys.metadata}, '$'), '$.hostId')
        END
    END
  END) = ${hostId}`;
}

function parseStoredMetadata(
  raw: string | null,
): MachineCredentialMetadata | null {
  if (typeof raw !== "string") return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
    if (typeof decoded === "string") decoded = JSON.parse(decoded);
  } catch {
    return null;
  }
  const parsed = machineCredentialMetadataSchema.safeParse(decoded);
  return parsed.success ? parsed.data : null;
}

function generateKey(prefix: string): string {
  let out = prefix;
  for (let i = 0; i < KEY_RANDOM_LENGTH; i += 1) {
    out += KEY_ALPHABET[randomInt(KEY_ALPHABET.length)];
  }
  return out;
}

function findKeyRow(db: MachineAuthDb, configId: string, token: string) {
  return db
    .select({
      id: authApiKeys.id,
      enabled: authApiKeys.enabled,
      remaining: authApiKeys.remaining,
      expiresAt: authApiKeys.expiresAt,
      metadata: authApiKeys.metadata,
    })
    .from(authApiKeys)
    .where(
      and(
        eq(authApiKeys.configId, configId),
        eq(authApiKeys.key, hashMachineAuthKey(token)),
      ),
    )
    .get();
}

function insertApiKeyRow(
  db: MachineAuthDb,
  input: {
    configId: string;
    prefix: string;
    metadata: MachineCredentialMetadata;
    remaining: number | null;
    expiresAt: Date | null;
    now: Date;
  },
): { key: string; keyId: string } {
  const key = generateKey(input.prefix);
  const keyId = randomBytes(24).toString("base64url");
  db.insert(authApiKeys)
    .values({
      id: keyId,
      start: key.slice(0, 6),
      prefix: input.prefix,
      key: hashMachineAuthKey(key),
      referenceId: MACHINE_AUTH_SYSTEM_USER_ID,
      enabled: true,
      rateLimitEnabled: false,
      rateLimitTimeWindow: 86_400_000,
      rateLimitMax: 10,
      requestCount: 0,
      remaining: input.remaining,
      expiresAt: input.expiresAt,
      createdAt: input.now,
      updatedAt: input.now,
      metadata: JSON.stringify(input.metadata),
      configId: input.configId,
    })
    .run();
  return { key, keyId };
}

function disableActiveKeysForHost(
  db: MachineAuthDb,
  configId: string,
  hostId: string,
  now: Date,
  preserveKeyId?: string,
): void {
  db.update(authApiKeys)
    .set({ enabled: false, updatedAt: now })
    .where(
      and(
        eq(authApiKeys.configId, configId),
        eq(authApiKeys.enabled, true),
        preserveKeyId === undefined
          ? undefined
          : ne(authApiKeys.id, preserveKeyId),
        metadataHasHostId(hostId),
      ),
    )
    .run();
}

export async function createMachineAuthService(args: {
  db: DbConnection;
  logger: ServerLogger;
}): Promise<MachineAuthService> {
  let readyPromise: Promise<void> | null = null;
  const hostOperations = new Map<string, Promise<unknown>>();

  async function ensureReady(): Promise<void> {
    if (!readyPromise) {
      readyPromise = Promise.resolve()
        .then(() => {
          const now = new Date();
          args.db
            .insert(authUsers)
            .values({
              id: MACHINE_AUTH_SYSTEM_USER_ID,
              name: MACHINE_AUTH_SYSTEM_USER_NAME,
              email: MACHINE_AUTH_SYSTEM_USER_EMAIL,
              emailVerified: true,
              image: null,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoNothing()
            .run();
        })
        .catch((error) => {
          readyPromise = null;
          throw error;
        });
    }
    await readyPromise;
  }

  function isValidEnrollRow(
    row: ReturnType<typeof findKeyRow>,
    hostId: string,
    now: Date,
  ): row is NonNullable<ReturnType<typeof findKeyRow>> {
    if (
      !row ||
      !row.enabled ||
      row.remaining !== 1 ||
      row.expiresAt === null ||
      row.expiresAt.getTime() <= now.getTime()
    ) {
      return false;
    }
    const metadata = parseStoredMetadata(row.metadata);
    if (!metadata) {
      args.logger.warn(
        { configId: DAEMON_ENROLL_CONFIG_ID, keyId: row.id },
        "Machine auth key metadata is missing required fields",
      );
      return false;
    }
    return metadata.hostId === hostId;
  }

  return {
    ensureReady,

    async enrollHost({ hostId, token, onEnrolled }) {
      if (!token || token.length > MAX_TOKEN_LENGTH) return null;
      if (
        !isValidEnrollRow(
          findKeyRow(args.db, DAEMON_ENROLL_CONFIG_ID, token),
          hostId,
          new Date(),
        )
      ) {
        return null;
      }
      return runSerialized(hostOperations, hostId, async () => {
        await ensureReady();
        return args.db.transaction(
          (tx) => {
            const now = new Date();
            const row = findKeyRow(tx, DAEMON_ENROLL_CONFIG_ID, token);
            if (!isValidEnrollRow(row, hostId, now)) return null;

            const consumed = tx
              .update(authApiKeys)
              .set({
                remaining: 0,
                requestCount: sql`${authApiKeys.requestCount} + 1`,
                lastRequest: now,
                updatedAt: now,
              })
              .where(
                and(
                  eq(authApiKeys.id, row.id),
                  eq(authApiKeys.configId, DAEMON_ENROLL_CONFIG_ID),
                  eq(authApiKeys.enabled, true),
                  eq(authApiKeys.remaining, 1),
                  isNotNull(authApiKeys.expiresAt),
                  gt(authApiKeys.expiresAt, now),
                ),
              )
              .run();
            if (consumed.changes !== 1) return null;

            const hostMetadata: MachineCredentialMetadata = { hostId };
            const hostKey = insertApiKeyRow(tx, {
              configId: DAEMON_HOST_CONFIG_ID,
              prefix: DAEMON_HOST_PREFIX,
              metadata: hostMetadata,
              remaining: null,
              expiresAt: null,
              now,
            });
            disableActiveKeysForHost(
              tx,
              DAEMON_HOST_CONFIG_ID,
              hostId,
              now,
              hostKey.keyId,
            );
            onEnrolled?.(tx, hostMetadata);
            return { hostKey: hostKey.key, metadata: hostMetadata };
          },
          { behavior: "immediate" },
        );
      });
    },

    async issueDaemonHostKey({ hostId }) {
      await ensureReady();
      return insertApiKeyRow(args.db, {
        configId: DAEMON_HOST_CONFIG_ID,
        prefix: DAEMON_HOST_PREFIX,
        metadata: { hostId },
        remaining: null,
        expiresAt: null,
        now: new Date(),
      }).key;
    },

    async issueHostEnrollKey({ enrollSource, hostId }) {
      return runSerialized(hostOperations, hostId, async () => {
        await ensureReady();
        return args.db.transaction(
          (tx) => {
            const now = new Date();
            const expiresAt = new Date(now.getTime() + ENROLL_KEY_TTL_MS);
            disableActiveKeysForHost(tx, DAEMON_ENROLL_CONFIG_ID, hostId, now);
            const created = insertApiKeyRow(tx, {
              configId: DAEMON_ENROLL_CONFIG_ID,
              prefix: DAEMON_ENROLL_PREFIX,
              metadata: { enrollSource, hostId },
              remaining: 1,
              expiresAt,
              now,
            });
            return { expiresAt: expiresAt.getTime(), key: created.key };
          },
          { behavior: "immediate" },
        );
      });
    },

    async pruneExpiredKeys() {
      await ensureReady();
      args.db
        .delete(authApiKeys)
        .where(
          and(
            inArray(authApiKeys.configId, [
              DAEMON_ENROLL_CONFIG_ID,
              DAEMON_HOST_CONFIG_ID,
            ]),
            isNotNull(authApiKeys.expiresAt),
            lt(authApiKeys.expiresAt, new Date()),
          ),
        )
        .run();
    },

    async revokeHostEnrollKeys({ hostId }) {
      await runSerialized(hostOperations, hostId, async () => {
        await ensureReady();
        disableActiveKeysForHost(
          args.db,
          DAEMON_ENROLL_CONFIG_ID,
          hostId,
          new Date(),
        );
      });
    },

    async revokeHostAuthKeys({ hostId }) {
      await runSerialized(hostOperations, hostId, async () => {
        await ensureReady();
        const now = new Date();
        args.db.transaction(
          (tx) => {
            disableActiveKeysForHost(tx, DAEMON_ENROLL_CONFIG_ID, hostId, now);
            disableActiveKeysForHost(tx, DAEMON_HOST_CONFIG_ID, hostId, now);
          },
          { behavior: "immediate" },
        );
      });
    },

    async verifyDaemonHostKey(token) {
      if (!token || token.length > MAX_TOKEN_LENGTH) return null;
      const row = findKeyRow(args.db, DAEMON_HOST_CONFIG_ID, token);
      if (!row || !row.enabled) return null;
      if (row.expiresAt !== null && row.expiresAt.getTime() <= Date.now()) {
        return null;
      }
      if (row.remaining !== null && row.remaining <= 0) return null;

      const metadata = parseStoredMetadata(row.metadata);
      if (!metadata) {
        args.logger.warn(
          { configId: DAEMON_HOST_CONFIG_ID, keyId: row.id },
          "Machine auth key metadata is missing required fields",
        );
        return null;
      }

      return { keyId: row.id, metadata };
    },
  };
}
