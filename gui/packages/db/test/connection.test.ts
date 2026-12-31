import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  createConnection,
  SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_CACHE_SIZE_KIB,
  SQLITE_MMAP_SIZE_BYTES,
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

describe("bapX database rolling upgrade compatibility", () => {
  it("keeps bb.db and preserves identity and writes when the old executable reopens it", () => {
    const directory = mkdtempSync(join(tmpdir(), "bb-rollback-"));
    // Simulate an upgrade from a persisted database with uncheckpointed WAL.
    const original = join(directory, "bb.db");
    const upgraded = join(directory, "fixture.db");
    const a = createConnection(original);
    try {
      a.$client.exec("PRAGMA wal_autocheckpoint=0; CREATE TABLE records (id TEXT PRIMARY KEY); INSERT INTO records VALUES ('old-session')");
      copyFileSync(original, upgraded);
      copyFileSync(`${original}-wal`, `${upgraded}-wal`);
      // Stop old executable and preserve the WAL copy at the canonical path.
      a.$client.close();
      copyFileSync(upgraded, original);
      copyFileSync(`${upgraded}-wal`, `${original}-wal`);
      const b = createConnection(original);
      b.$client.exec("INSERT INTO records VALUES ('new-marker')");
      b.$client.close();
      const rolledBack = createConnection(original);
      try {
        expect(rolledBack.$client.prepare("SELECT id FROM records ORDER BY id").all())
          .toEqual([{ id: "new-marker" }, { id: "old-session" }]);
        expect(existsSync(join(directory, "cloudroom.db"))).toBe(false);
      } finally { rolledBack.$client.close(); }
    } finally {
      if (a.$client.open) a.$client.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(["", "-wal", "-shm", "-journal", ".migrate.lock"])(
    "rejects ambiguous alternate upstream files (%s) without touching them",
    (suffix) => {
      const directory = mkdtempSync(join(tmpdir(), "bb-ambiguous-"));
      const original = join(directory, "bb.db");
      const alternate = join(directory, `cloudroom.db${suffix}`);
      try {
        writeFileSync(alternate, "preserved bytes");
        expect(() => createConnection(original)).toThrow(/reconcile.*offline/);
        expect(existsSync(original)).toBe(false);
        expect(readFileSync(alternate, "utf8")).toBe("preserved bytes");
      } finally { rmSync(directory, { recursive: true, force: true }); }
    },
  );
});
