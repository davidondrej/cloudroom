import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  authApiKeys,
  authUsers,
  createConnection,
  migrate,
} from "@cloudroom/db";
import { afterEach, describe, expect, it } from "vitest";
import { initDb } from "../src/db.js";
import {
  createMachineAuthService,
  hashMachineAuthKey,
} from "../src/services/machine-auth.js";

const tempDirs: string[] = [];

const testLogger = {
  debug(): void {},
  error(): void {},
  info(): void {},
  warn(): void {},
};

async function makeTempDir(): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), "bb-machine-auth-"));
  tempDirs.push(dataDir);
  return dataDir;
}

async function createMachineAuthHarness() {
  const db = initDb(":memory:");
  const machineAuth = await createMachineAuthService({
    db,
    logger: testLogger,
  });
  await machineAuth.ensureReady();

  return {
    db,
    machineAuth,
  };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })),
  );
});

describe("machine auth service", () => {
  it("stores daemon host keys hashed at rest", async () => {
    const harness = await createMachineAuthHarness();

    const issuedKey = await harness.machineAuth.issueDaemonHostKey({
      hostId: "host_hashed",
    });

    const storedKey = harness.db
      .select({
        key: authApiKeys.key,
      })
      .from(authApiKeys)
      .where(eq(authApiKeys.configId, "daemon-host"))
      .get();

    expect(storedKey?.key).toBeTruthy();
    expect(storedKey?.key).not.toBe(issuedKey);
    expect(storedKey?.key).not.toContain("bbdh_");
  });

  it("revokes older daemon host keys when a host reenrolls", async () => {
    const harness = await createMachineAuthHarness();
    const hostId = "host_reenroll";
    const olderKey = await harness.machineAuth.issueDaemonHostKey({
      hostId,
    });
    const staleKey = await harness.machineAuth.issueDaemonHostKey({
      hostId,
    });
    const joinMaterial = await harness.machineAuth.issueHostEnrollKey({
      enrollSource: "loopback",
      hostId,
    });

    const reenrolled = await harness.machineAuth.enrollHost({
      hostId,
      token: joinMaterial.key,
    });

    expect(reenrolled).not.toBeNull();
    if (!reenrolled) {
      throw new Error("Expected reenrollment to succeed");
    }
    await expect(
      harness.machineAuth.verifyDaemonHostKey(olderKey),
    ).resolves.toBeNull();
    await expect(
      harness.machineAuth.verifyDaemonHostKey(staleKey),
    ).resolves.toBeNull();
    await expect(
      harness.machineAuth.verifyDaemonHostKey(reenrolled.hostKey),
    ).resolves.toMatchObject({
      metadata: {
        hostId,
      },
    });
  });

  it("prunes expired machine auth rows", async () => {
    const harness = await createMachineAuthHarness();
    await harness.machineAuth.issueHostEnrollKey({
      enrollSource: "loopback",
      hostId: "host_expired_key",
    });

    const createdKey = harness.db
      .select({
        id: authApiKeys.id,
      })
      .from(authApiKeys)
      .where(eq(authApiKeys.configId, "daemon-enroll"))
      .get();

    expect(createdKey?.id).toBeTruthy();

    await harness.db
      .update(authApiKeys)
      .set({
        expiresAt: new Date(Date.now() - 1_000),
      })
      .where(eq(authApiKeys.id, createdKey?.id ?? ""))
      .run();

    await harness.machineAuth.pruneExpiredKeys();

    const remainingKey = harness.db
      .select({
        id: authApiKeys.id,
      })
      .from(authApiKeys)
      .where(eq(authApiKeys.id, createdKey?.id ?? ""))
      .get();

    expect(remainingKey).toBeUndefined();
  });

  it("leaves expired non-machine api keys untouched when pruning", async () => {
    const harness = await createMachineAuthHarness();
    const systemUser = harness.db
      .select({
        id: authUsers.id,
      })
      .from(authUsers)
      .get();

    expect(systemUser?.id).toBeTruthy();
    if (!systemUser) {
      throw new Error("Expected machine auth system user");
    }
    await harness.db
      .insert(authApiKeys)
      .values({
        id: "apikey_owner_cli_expired",
        name: null,
        start: null,
        prefix: "bboc_",
        key: "hashed-owner-cli-key",
        referenceId: systemUser.id,
        refillInterval: null,
        refillAmount: null,
        lastRefillAt: null,
        enabled: true,
        rateLimitEnabled: false,
        rateLimitTimeWindow: 60_000,
        rateLimitMax: 100,
        requestCount: 0,
        remaining: null,
        lastRequest: null,
        expiresAt: new Date(Date.now() - 1_000),
        createdAt: new Date(),
        updatedAt: new Date(),
        permissions: null,
        metadata: null,
        configId: "owner-cli",
      })
      .run();

    await harness.machineAuth.pruneExpiredKeys();

    const remainingKey = harness.db
      .select({
        id: authApiKeys.id,
      })
      .from(authApiKeys)
      .where(eq(authApiKeys.id, "apikey_owner_cli_expired"))
      .get();

    expect(remainingKey).toMatchObject({
      id: "apikey_owner_cli_expired",
    });
  });

  it("verifies and revokes golden better-auth rows, double-encoded metadata, and survives malformed rows", async () => {
    const harness = await createMachineAuthHarness();
    const now = new Date();
    // Exact row and token generated by @better-auth/api-key@1.7.25
    const goldenToken =
      "bbdh_hrJKopdEQHiypNVFdBokdazrteWNIprtIXKangfCtpWSNoIVAStoduNtCoUzsCKV";
    const doubleToken = "bbdh_" + "A".repeat(64);
    const malformedToken = "bbdh_" + "B".repeat(64);
    const baseRow = {
      name: null,
      prefix: "bbdh_",
      referenceId: "bb-machine-auth-system-user",
      refillInterval: null,
      refillAmount: null,
      lastRefillAt: null,
      enabled: true,
      rateLimitEnabled: false,
      rateLimitTimeWindow: 86_400_000,
      rateLimitMax: 10,
      requestCount: 0,
      remaining: null,
      lastRequest: null,
      expiresAt: null,
      createdAt: now,
      updatedAt: now,
      permissions: null,
      configId: "daemon-host",
    };

    harness.db
      .insert(authApiKeys)
      .values([
        {
          ...baseRow,
          id: "Sy95AxhQWoc8t82wfxhekTsFfnoBNSkK",
          start: "bbdh_h",
          key: "l0z2flNyBKAb_ZqcDwtELXRUZIvBZ1pdWUTkw-hmxgY",
          metadata: '{"hostId":"host_golden_active"}',
        },
        {
          ...baseRow,
          id: "golden_legacy_double",
          start: "bbdh_A",
          key: hashMachineAuthKey(doubleToken),
          metadata: JSON.stringify(
            JSON.stringify({
              hostId: "host_golden_double",
              hostType: "persistent",
            }),
          ),
        },
        {
          ...baseRow,
          id: "malformed_outer",
          start: "bbdh_B",
          key: hashMachineAuthKey(malformedToken),
          metadata: "{broken",
        },
        {
          ...baseRow,
          id: "malformed_inner",
          start: "bbdh_C",
          key: hashMachineAuthKey("bbdh_" + "C".repeat(64)),
          metadata: JSON.stringify("{broken"),
        },
      ])
      .run();

    await expect(
      harness.machineAuth.verifyDaemonHostKey(goldenToken),
    ).resolves.toEqual({
      keyId: "Sy95AxhQWoc8t82wfxhekTsFfnoBNSkK",
      metadata: { hostId: "host_golden_active" },
    });
    await expect(
      harness.machineAuth.verifyDaemonHostKey(doubleToken),
    ).resolves.toEqual({
      keyId: "golden_legacy_double",
      metadata: { hostId: "host_golden_double" },
    });
    await expect(
      harness.machineAuth.verifyDaemonHostKey(malformedToken),
    ).resolves.toBeNull();

    // Malformed rows must not abort SQL revocation for other hosts
    await harness.machineAuth.revokeHostAuthKeys({
      hostId: "host_golden_double",
    });
    await expect(
      harness.machineAuth.verifyDaemonHostKey(doubleToken),
    ).resolves.toBeNull();
    await expect(
      harness.machineAuth.verifyDaemonHostKey(goldenToken),
    ).resolves.not.toBeNull();
  });

  it("performs zero SQLite writes during verifyDaemonHostKey", async () => {
    const harness = await createMachineAuthHarness();
    const hostKey = await harness.machineAuth.issueDaemonHostKey({
      hostId: "host_readonly_verify",
    });

    harness.db.$client.pragma("query_only = ON");
    try {
      await expect(
        harness.machineAuth.verifyDaemonHostKey(hostKey),
      ).resolves.toMatchObject({
        metadata: { hostId: "host_readonly_verify" },
      });
    } finally {
      harness.db.$client.pragma("query_only = OFF");
    }

    const row = harness.db
      .select({
        lastRequest: authApiKeys.lastRequest,
        requestCount: authApiKeys.requestCount,
      })
      .from(authApiKeys)
      .where(eq(authApiKeys.key, hashMachineAuthKey(hostKey)))
      .get();
    expect(row).toEqual({ lastRequest: null, requestCount: 0 });
  });

  it("enforces strict single-use enroll keys without burning on wrong hostId", async () => {
    const harness = await createMachineAuthHarness();
    const hostKey = await harness.machineAuth.issueDaemonHostKey({
      hostId: "host_strict",
    });
    const enroll = await harness.machineAuth.issueHostEnrollKey({
      enrollSource: "loopback",
      hostId: "host_strict",
    });

    // Wrong configId rejected in both directions
    await expect(
      harness.machineAuth.verifyDaemonHostKey(enroll.key),
    ).resolves.toBeNull();
    await expect(
      harness.machineAuth.enrollHost({ hostId: "host_strict", token: hostKey }),
    ).resolves.toBeNull();

    // Wrong hostId rejected without consuming the enroll key
    await expect(
      harness.machineAuth.enrollHost({
        hostId: "host_other",
        token: enroll.key,
      }),
    ).resolves.toBeNull();

    // Null remaining or null expiresAt must be rejected on daemon-enroll
    const enrollHash = hashMachineAuthKey(enroll.key);
    harness.db
      .update(authApiKeys)
      .set({ remaining: null })
      .where(eq(authApiKeys.key, enrollHash))
      .run();
    await expect(
      harness.machineAuth.enrollHost({
        hostId: "host_strict",
        token: enroll.key,
      }),
    ).resolves.toBeNull();

    harness.db
      .update(authApiKeys)
      .set({ remaining: 1, expiresAt: null })
      .where(eq(authApiKeys.key, enrollHash))
      .run();
    await expect(
      harness.machineAuth.enrollHost({
        hostId: "host_strict",
        token: enroll.key,
      }),
    ).resolves.toBeNull();

    // Restoring strict fields allows the legitimate single-use exchange once
    harness.db
      .update(authApiKeys)
      .set({ expiresAt: new Date(Date.now() + 60_000) })
      .where(eq(authApiKeys.key, enrollHash))
      .run();
    await expect(
      harness.machineAuth.enrollHost({
        hostId: "host_strict",
        token: enroll.key,
      }),
    ).resolves.not.toBeNull();
    await expect(
      harness.machineAuth.enrollHost({
        hostId: "host_strict",
        token: enroll.key,
      }),
    ).resolves.toBeNull();
  });

  it("handles atomic rollback and duplicate enroll across two connections", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "race.db");
    const db1 = createConnection(dbPath);
    migrate(db1);
    const db2 = createConnection(dbPath);
    try {
      const svc1 = await createMachineAuthService({
        db: db1,
        logger: testLogger,
      });
      const svc2 = await createMachineAuthService({
        db: db2,
        logger: testLogger,
      });
      await svc1.ensureReady();
      await svc2.ensureReady();

      const existingHostKey = await svc1.issueDaemonHostKey({
        hostId: "host_race",
      });
      const enroll = await svc1.issueHostEnrollKey({
        enrollSource: "loopback",
        hostId: "host_race",
      });

      // Injected failure inside onEnrolled rolls back both consume and old-key revoke
      await expect(
        svc1.enrollHost({
          hostId: "host_race",
          token: enroll.key,
          onEnrolled() {
            throw new Error("boom");
          },
        }),
      ).rejects.toThrow("boom");
      await expect(
        svc1.verifyDaemonHostKey(existingHostKey),
      ).resolves.not.toBeNull();

      // Concurrent exchange across two separate SQLite connections: exactly one wins
      const results = await Promise.all([
        svc1.enrollHost({ hostId: "host_race", token: enroll.key }),
        svc2.enrollHost({ hostId: "host_race", token: enroll.key }),
      ]);
      const winners = results.filter((r) => r !== null);
      expect(winners).toHaveLength(1);
      await expect(
        svc1.verifyDaemonHostKey(existingHostKey),
      ).resolves.toBeNull();
      await expect(
        svc2.verifyDaemonHostKey(winners[0]!.hostKey),
      ).resolves.toMatchObject({ metadata: { hostId: "host_race" } });
    } finally {
      db1.$client.close();
      db2.$client.close();
    }
  });
});
