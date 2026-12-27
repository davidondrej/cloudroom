import Database from "better-sqlite3";
import { execFile } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  createConnection,
  migrateLegacyDatabaseFile,
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_CACHE_SIZE_KIB,
  SQLITE_MMAP_SIZE_BYTES,
  type LegacyDatabaseMigrationLogger,
  type SlowDbQueryLogger,
  type SlowDbQueryLogFields,
} from "../src/connection.js";
import { migrate } from "../src/migrate.js";
import { hosts } from "../src/schema.js";

interface LoggedInfo {
  fields: SlowDbQueryLogFields;
  message: string;
}

class CapturingSlowQueryLogger implements SlowDbQueryLogger {
  readonly infoLogs: LoggedInfo[] = [];

  info(fields: SlowDbQueryLogFields, message: string): void {
    this.infoLogs.push({ fields, message });
  }

  clear(): void {
    this.infoLogs.length = 0;
  }
}

function getOnlyInfoLog(logger: CapturingSlowQueryLogger): LoggedInfo {
  expect(logger.infoLogs).toHaveLength(1);
  const infoLog = logger.infoLogs[0];
  if (!infoLog) {
    throw new Error("Expected slow query info log");
  }
  return infoLog;
}

describe("createConnection", () => {
  it("logs slow prepared statement executions without parameter values", () => {
    const logger = new CapturingSlowQueryLogger();
    const db = createConnection(":memory:", {
      slowQueryLogger: logger,
      slowQueryThresholdMs: 0,
    });

    db.$client.prepare("SELECT ? AS value").get("sensitive-value");

    const infoLog = getOnlyInfoLog(logger);
    expect(infoLog.message).toBe("Slow DB query");
    expect(infoLog.fields.operation).toBe("get");
    expect(infoLog.fields.bindingArgumentCount).toBe(1);
    expect(infoLog.fields.sql).toBe("SELECT ? AS value");
    expect(infoLog.fields.sql).not.toContain("sensitive-value");

    db.$client.close();
  });

  it("redacts SQL string literals in slow query logs", () => {
    const logger = new CapturingSlowQueryLogger();
    const db = createConnection(":memory:", {
      slowQueryLogger: logger,
      slowQueryThresholdMs: 0,
    });

    db.$client.prepare("SELECT 'sensitive-literal' AS value").get();

    const infoLog = getOnlyInfoLog(logger);
    expect(infoLog.fields.sql).toBe("SELECT '?' AS value");
    expect(infoLog.fields.sql).not.toContain("sensitive-literal");

    db.$client.close();
  });

  it("logs slow drizzle ORM statement executions", () => {
    const logger = new CapturingSlowQueryLogger();
    const db = createConnection(":memory:", {
      slowQueryLogger: logger,
      slowQueryThresholdMs: 0,
    });
    migrate(db);
    db.insert(hosts)
      .values({
        createdAt: 1,
        id: "host-drizzle",
        name: "Drizzle Host",
        type: "persistent",
        updatedAt: 1,
      })
      .run();
    logger.clear();

    const row = db
      .select()
      .from(hosts)
      .where(eq(hosts.id, "host-drizzle"))
      .get();

    expect(row?.name).toBe("Drizzle Host");
    const infoLog = getOnlyInfoLog(logger);
    expect(infoLog.message).toBe("Slow DB query");
    expect(infoLog.fields.operation).toBe("get");
    expect(infoLog.fields.bindingArgumentCount).toBe(1);
    expect(infoLog.fields.sql).toContain("from");
    expect(infoLog.fields.sql).toContain("hosts");
    expect(infoLog.fields.sql).not.toContain("host-drizzle");

    db.$client.close();
  });

  it("keeps truncated slow query SQL within the logged length limit", () => {
    const logger = new CapturingSlowQueryLogger();
    const db = createConnection(":memory:", {
      slowQueryLogger: logger,
      slowQueryThresholdMs: 0,
    });
    const longSql = `SELECT '${"x".repeat(1_200)}' AS value, ${"1 OR ".repeat(
      300,
    )} 1`;

    db.$client.prepare(longSql).get();

    const infoLog = getOnlyInfoLog(logger);
    expect(infoLog.fields.sql).toHaveLength(1_000);
    expect(infoLog.fields.sql.endsWith("...")).toBe(true);

    db.$client.close();
  });

  it("applies the hot-path sqlite pragmas on a file database", () => {
    const directory = mkdtempSync(join(tmpdir(), "bb-db-pragmas-"));
    const db = createConnection(join(directory, "bb.db"));

    try {
      expect(SQLITE_CACHE_SIZE_KIB).toBe(
        process.platform === "linux" ? 32_768 : 262_144,
      );
      expect(
        db.$client.prepare("PRAGMA cache_size").get() as {
          cache_size: number;
        },
      ).toEqual({ cache_size: -SQLITE_CACHE_SIZE_KIB });
      expect(
        db.$client.prepare("PRAGMA synchronous").get() as {
          synchronous: number;
        },
      ).toEqual({ synchronous: 1 });
      expect(
        db.$client.prepare("PRAGMA mmap_size").get() as { mmap_size: number },
      ).toEqual({ mmap_size: SQLITE_MMAP_SIZE_BYTES });
      expect(
        db.$client.prepare("PRAGMA busy_timeout").get() as { timeout: number },
      ).toEqual({ timeout: SQLITE_BUSY_TIMEOUT_MS });
      expect(
        db.$client.prepare("PRAGMA journal_mode").get() as {
          journal_mode: string;
        },
      ).toEqual({ journal_mode: "wal" });
    } finally {
      db.$client.close();
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "keeps the database and its WAL files owner-only (#2537)",
    () => {
      const directory = mkdtempSync(join(tmpdir(), "bb-db-mode-"));
      const path = join(directory, "bb.db");
      const files = [path, `${path}-wal`, `${path}-shm`];
      const modes = () => files.map((file) => statSync(file).mode & 0o777);
      try {
        const db = createConnection(path);
        db.$client.exec("CREATE TABLE t (v TEXT)");
        expect(modes()).toEqual([0o600, 0o600, 0o600]);
        for (const file of files) chmodSync(file, 0o644);
        createConnection(path).$client.close();
        expect(modes()).toEqual([0o600, 0o600, 0o600]);
        db.$client.close();
      } finally {
        rmSync(directory, { force: true, recursive: true });
      }
    },
  );
});

class CapturingMigrationLogger implements LegacyDatabaseMigrationLogger {
  readonly infos: string[] = [];
  readonly warns: string[] = [];

  info(_fields: Record<string, unknown>, message: string): void {
    this.infos.push(message);
  }

  warn(_fields: Record<string, unknown>, message: string): void {
    this.warns.push(message);
  }
}

describe("migrateLegacyDatabaseFile", () => {
  it("checkpoints unmerged WAL frames and atomically renames bb.db to cloudroom.db", () => {
    const sourceDir = mkdtempSync(join(tmpdir(), "cloudroom-db-mig-src-"));
    const targetDir = mkdtempSync(join(tmpdir(), "cloudroom-db-mig-dst-"));
    const sourceDbPath = join(sourceDir, "bb.db");
    const legacyPath = join(targetDir, "bb.db");
    const targetPath = join(targetDir, "cloudroom.db");
    const logger = new CapturingMigrationLogger();

    try {
      const source = new Database(sourceDbPath);
      try {
        source.pragma("journal_mode = WAL");
        source.pragma("wal_autocheckpoint = 0");
        source.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)");
        source.exec("INSERT INTO items (id, name) VALUES (1, 'from-wal')");
        // Copy while uncheckpointed frames sit only in bb.db-wal (crash snapshot).
        for (const suffix of ["", "-wal", "-shm"]) {
          if (existsSync(`${sourceDbPath}${suffix}`)) {
            copyFileSync(`${sourceDbPath}${suffix}`, `${legacyPath}${suffix}`);
          }
        }
      } finally {
        source.close();
      }

      expect(statSync(`${legacyPath}-wal`).size).toBeGreaterThan(0);

      const resolved = migrateLegacyDatabaseFile({
        legacyPath,
        logger,
        targetPath,
      });

      expect(resolved).toBe(targetPath);
      expect(existsSync(targetPath)).toBe(true);
      expect(existsSync(legacyPath)).toBe(false);
      expect(existsSync(`${legacyPath}-wal`)).toBe(false);
      expect(existsSync(`${legacyPath}-shm`)).toBe(false);
      expect(logger.warns).toHaveLength(0);

      const migrated = createConnection(targetPath);
      try {
        const rows = migrated.$client
          .prepare("SELECT id, name FROM items")
          .all() as Array<{ id: number; name: string }>;
        expect(rows).toEqual([{ id: 1, name: "from-wal" }]);
      } finally {
        migrated.$client.close();
      }
    } finally {
      rmSync(sourceDir, { force: true, recursive: true });
      rmSync(targetDir, { force: true, recursive: true });
    }
  });

  it("defers rename when an external connection holds bb.db open, then migrates once released", () => {
    const directory = mkdtempSync(join(tmpdir(), "cloudroom-db-mig-lock-"));
    const legacyPath = join(directory, "bb.db");
    const targetPath = join(directory, "cloudroom.db");
    const logger = new CapturingMigrationLogger();

    try {
      const writer = new Database(legacyPath);
      writer.pragma("journal_mode = WAL");
      writer.pragma("wal_autocheckpoint = 0");
      writer.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)");
      writer.exec("INSERT INTO items (id, name) VALUES (1, 'locked-row')");

      const reader = new Database(legacyPath);
      reader.exec("BEGIN");
      reader.prepare("SELECT * FROM items").all();
      writer.close();

      try {
        const deferred = migrateLegacyDatabaseFile({
          legacyPath,
          logger,
          targetPath,
        });
        expect(deferred).toBe(legacyPath);
        expect(existsSync(targetPath)).toBe(false);
        expect(existsSync(legacyPath)).toBe(true);
        expect(logger.warns.length).toBeGreaterThan(0);
      } finally {
        reader.exec("COMMIT");
        reader.close();
      }

      const migratedPath = migrateLegacyDatabaseFile({
        legacyPath,
        logger,
        targetPath,
      });
      expect(migratedPath).toBe(targetPath);
      expect(existsSync(targetPath)).toBe(true);
      expect(existsSync(legacyPath)).toBe(false);

      const migrated = createConnection(targetPath);
      try {
        const rows = migrated.$client
          .prepare("SELECT id, name FROM items")
          .all() as Array<{ id: number; name: string }>;
        expect(rows).toEqual([{ id: 1, name: "locked-row" }]);
      } finally {
        migrated.$client.close();
      }
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("never overwrites an existing cloudroom.db when a leftover bb.db is also present", () => {
    const directory = mkdtempSync(join(tmpdir(), "cloudroom-db-mig-both-"));
    const legacyPath = join(directory, "bb.db");
    const targetPath = join(directory, "cloudroom.db");
    const logger = new CapturingMigrationLogger();

    try {
      const legacy = new Database(legacyPath);
      legacy.exec("CREATE TABLE marker (source TEXT)");
      legacy.exec("INSERT INTO marker (source) VALUES ('legacy')");
      legacy.close();

      const target = new Database(targetPath);
      target.exec("CREATE TABLE marker (source TEXT)");
      target.exec("INSERT INTO marker (source) VALUES ('target')");
      target.close();

      const resolved = migrateLegacyDatabaseFile({
        legacyPath,
        logger,
        targetPath,
      });

      expect(resolved).toBe(targetPath);
      expect(logger.warns).toHaveLength(1);

      const reopened = createConnection(targetPath);
      try {
        const row = reopened.$client
          .prepare("SELECT source FROM marker")
          .get() as { source: string };
        expect(row.source).toBe("target");
      } finally {
        reopened.$client.close();
      }
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("replaces a 0-byte cloudroom.db placeholder with legacy bb.db", () => {
    const directory = mkdtempSync(join(tmpdir(), "cloudroom-db-mig-empty-"));
    const legacyPath = join(directory, "bb.db");
    const targetPath = join(directory, "cloudroom.db");
    const logger = new CapturingMigrationLogger();

    try {
      const legacy = new Database(legacyPath);
      legacy.pragma("journal_mode = WAL");
      legacy.exec("CREATE TABLE items (name TEXT)");
      legacy.exec("INSERT INTO items (name) VALUES ('real-data')");
      legacy.close();
      writeFileSync(targetPath, "");

      const resolved = migrateLegacyDatabaseFile({
        legacyPath,
        logger,
        targetPath,
      });

      expect(resolved).toBe(targetPath);
      expect(existsSync(legacyPath)).toBe(false);

      const migrated = createConnection(targetPath);
      try {
        const row = migrated.$client
          .prepare("SELECT name FROM items")
          .get() as { name: string };
        expect(row.name).toBe("real-data");
      } finally {
        migrated.$client.close();
      }
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("handles concurrent startups without overwriting cloudroom.db or recreating bb.db", async () => {
    const execFileAsync = promisify(execFile);
    const rootDir = mkdtempSync(join(tmpdir(), "cloudroom-db-mig-race-"));
    const connectionModulePath = fileURLToPath(
      new URL("../src/connection.ts", import.meta.url),
    );
    const rounds = 10;
    const dirs: string[] = [];

    try {
      for (let index = 0; index < rounds; index++) {
        const dir = join(rootDir, `run-${index}`);
        mkdirSync(dir, { recursive: true });
        const legacyPath = join(dir, "bb.db");
        const targetPath = join(dir, "cloudroom.db");
        const seeded = createConnection(legacyPath);
        seeded.$client.exec("CREATE TABLE items (value TEXT)");
        seeded.$client.exec(`INSERT INTO items (value) VALUES ('row-${index}')`);
        seeded.$client.close();
        // Half the rounds also plant a 0-byte cloudroom.db placeholder.
        if (index % 2 === 1) {
          writeFileSync(targetPath, "");
        }
        dirs.push(dir);
      }

      const workerScript = `
        import { join } from "node:path";
        import { createConnection, migrateLegacyDatabaseFile } from ${JSON.stringify(connectionModulePath)};
        const dirs = JSON.parse(process.argv[1]);
        const results = [];
        for (const dir of dirs) {
          const legacyPath = join(dir, "bb.db");
          const targetPath = join(dir, "cloudroom.db");
          const resolved = migrateLegacyDatabaseFile({ legacyPath, targetPath });
          const db = createConnection(resolved);
          const row = db.$client.prepare("SELECT value FROM items").get();
          db.$client.close();
          results.push({ resolved, value: row?.value ?? null });
        }
        process.stdout.write(JSON.stringify(results));
      `;

      const runChild = () =>
        execFileAsync(process.execPath, [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          workerScript,
          JSON.stringify(dirs),
        ]);

      const [first, second] = await Promise.all([runChild(), runChild()]);
      const firstResults = JSON.parse(first.stdout) as Array<{
        resolved: string;
        value: string | null;
      }>;
      const secondResults = JSON.parse(second.stdout) as Array<{
        resolved: string;
        value: string | null;
      }>;

      for (let index = 0; index < rounds; index++) {
        const dir = dirs[index]!;
        const legacyPath = join(dir, "bb.db");
        const targetPath = join(dir, "cloudroom.db");
        expect(firstResults[index]).toEqual({
          resolved: targetPath,
          value: `row-${index}`,
        });
        expect(secondResults[index]).toEqual({
          resolved: targetPath,
          value: `row-${index}`,
        });
        expect(existsSync(targetPath)).toBe(true);
        expect(existsSync(legacyPath)).toBe(false);
        expect(existsSync(`${targetPath}.migrate.lock`)).toBe(false);
      }
    } finally {
      rmSync(rootDir, { force: true, recursive: true });
    }
  });
});
