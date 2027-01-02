import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createConnection,
  migrate,
  upsertInstalledPlugin,
  type DbConnection,
} from "@cloudroom/db";
import { PLUGIN_SDK_MAJOR, PLUGIN_SDK_VERSION } from "@cloudroom/domain";
import type { Logger } from "@cloudroom/logger";
import { createAiServiceRegistry } from "../../../src/services/ai/ai-service-registry.js";
import {
  createPluginService,
  type PluginService,
} from "../../../src/services/plugins/plugin-service.js";
import { testLogger } from "../../helpers/test-app.js";
import { createNoopTelemetryService } from "../../../src/services/system/telemetry.js";

const logger = testLogger as unknown as Logger;

function gitPersistence(url: string, requestedRef: string) {
  return {
    provenance: { kind: "direct" } as const,
    sourceIntent: {
      kind: "git" as const,
      url,
      subdirectory: null,
      selector: {
        kind: "ref" as const,
        ref: requestedRef,
        refKind: "branch" as const,
      },
    },
    exactResolution: { kind: "git" as const, commit: "test-commit" },
    updateState: {
      lastCheckAt: null,
      availableCompatibleVersion: null,
      newestIncompatibleVersion: null,
      statusDetail: null,
    },
    activeArtifactId: null,
  };
}

const THROWING_SERVER_TS = `throw new Error("source must not load");\n`;

const PREBUILT_SERVER_JS = `export default async function plugin(bb) {
  bb.log.info("dist");
  globalThis.__prebuiltDistLoads = (globalThis.__prebuiltDistLoads ?? 0) + 1;
}
`;

describe("prebuilt server bundle loading", () => {
  let db: DbConnection;
  let workDir: string;
  let service: PluginService;

  beforeEach(async () => {
    db = createConnection(":memory:");
    migrate(db);
    workDir = await mkdtemp(join(tmpdir(), "bb-plugin-prebuilt-"));
    service = createPluginService({
      aiServices: createAiServiceRegistry(),
      telemetry: createNoopTelemetryService(),
      db,
      hub: {
        getDaemonSessionIdForHost: () => null,
        notifyPluginSignal: () => 0,
        notifySystem: () => {},
      },
      logger,
      dataDir: join(workDir, "data"),
      appVersion: "0.9.0",
      loadTimeoutMs: 2000,
    });
  });

  afterEach(async () => {
    await service.stop();
    await rm(workDir, { recursive: true, force: true });
  });

  async function writePrebuiltPlugin(
    name: string,
    options: { sdkMajor?: number; sdkVersion?: string; parent?: string } = {},
  ): Promise<string> {
    const rootDir = join(options.parent ?? workDir, name);
    await mkdir(join(rootDir, "dist"), { recursive: true });
    await writeFile(
      join(rootDir, "package.json"),
      JSON.stringify({
        name,
        version: "0.1.0",
        bb: {
          name: "Prebuilt server fixture",
          description: "Prebuilt plugin server fixture.",
          branding: { icon: "Zap" },
          server: "./server.ts",
        },
      }),
    );
    await writeFile(join(rootDir, "server.ts"), THROWING_SERVER_TS);
    await writeFile(join(rootDir, "dist", "server.js"), PREBUILT_SERVER_JS);
    await writeFile(
      join(rootDir, "dist", "server.meta.json"),
      JSON.stringify({
        sdkMajor: options.sdkMajor ?? PLUGIN_SDK_MAJOR,
        sdkVersion: options.sdkVersion ?? PLUGIN_SDK_VERSION,
      }),
    );
    return rootDir;
  }

  it("prefers a fresh dist/server.js for git installs (source never evaluated)", async () => {
    const rootDir = await writePrebuiltPlugin("bb-plugin-gitdist");
    upsertInstalledPlugin(db, {
      ...gitPersistence("https://github.com/acme/bb-plugin-gitdist", "v1"),
      id: "gitdist",
      source: "git:github.com/acme/bb-plugin-gitdist@v1",
      rootDir,
      version: "0.1.0",
      enabled: true,
    });
    const before =
      ((globalThis as Record<string, unknown>).__prebuiltDistLoads as
        | number
        | undefined) ?? 0;
    await service.reload("gitdist");

    const entry = service.list().find((plugin) => plugin.id === "gitdist");
    expect(entry?.status).toBe("running");
    expect(entry?.statusDetail).toBeNull();
    expect((globalThis as Record<string, unknown>).__prebuiltDistLoads).toBe(
      before + 1,
    );
  });

  async function writeBrokenSqlite() {
    // Model an install with scripts disabled, even when pnpm exposes SQLite via NODE_PATH.
    const sqlite = join(workDir, "node_modules", "better-sqlite3");
    await mkdir(sqlite, { recursive: true });
    await writeFile(
      join(sqlite, "index.js"),
      'require("./build/Release/better_sqlite3.node");',
    );
  }

  it("supplies SQLite to a symlinked git bundle until disabled", async () => {
    const target = await writePrebuiltPlugin("bb-plugin-sqlite");
    const rootDir = join(workDir, "linked-plugin");
    await symlink(target, rootDir, "junction");
    await writeBrokenSqlite();
    await writeFile(
      join(rootDir, "dist", "server.js"),
      `import Database from "better-sqlite3";
       import { createRequire } from "node:module";
       const require = createRequire(import.meta.url);
       export default function plugin() {
         new Database(":memory:").close();
         const Sqlite = require("better-sqlite3");
         new Sqlite(":memory:").close();
       }`,
    );
    upsertInstalledPlugin(db, {
      ...gitPersistence("https://github.com/acme/bb-plugin-sqlite", "v1"),
      id: "sqlite",
      source: "git:github.com/acme/bb-plugin-sqlite@v1",
      rootDir,
      version: "0.1.0",
      enabled: true,
    });
    await service.reload("sqlite");
    const entry = service.list().find((plugin) => plugin.id === "sqlite");
    expect(entry?.status, entry?.statusDetail ?? undefined).toBe("running");
    await service.setEnabled("sqlite", false);
    const fromPlugin = createRequire(join(rootDir, "dist", "server.js"));
    expect(() => fromPlugin("better-sqlite3")).toThrow(
      expect.objectContaining({ code: "MODULE_NOT_FOUND" }),
    );
  });

  it("supplies SQLite to dependencies hoisted inside an npm install", async () => {
    await writeBrokenSqlite();
    const packageName = "@acme/bb-plugin-sqlite";
    const modules = join(workDir, "node_modules");
    const rootDir = await writePrebuiltPlugin(packageName, { parent: modules });
    await mkdir(join(modules, "reader"));
    await writeFile(
      join(modules, "reader", "index.js"),
      'module.exports = () => new (require("better-sqlite3"))(":memory:").close();',
    );
    await writeFile(
      join(rootDir, "dist", "server.js"),
      'import read from "reader"; export default function plugin() { read(); }',
    );
    upsertInstalledPlugin(db, {
      id: "sqlite",
      source: `npm:${packageName}`,
      provenance: { kind: "direct" },
      sourceIntent: {
        kind: "npm",
        packageName,
        registry: "https://registry.npmjs.org",
        requestedSpec: "",
        specKind: "default",
      },
      exactResolution: { kind: "npm", version: "0.1.0", integrity: "test" },
      updateState: {
        lastCheckAt: null,
        availableCompatibleVersion: null,
        newestIncompatibleVersion: null,
        statusDetail: null,
      },
      activeArtifactId: null,
      rootDir,
      version: "0.1.0",
      enabled: true,
    });
    await service.reload("sqlite");
    const entry = service.list().find((plugin) => plugin.id === "sqlite");
    expect(entry?.status, entry?.statusDetail ?? undefined).toBe("running");
  });

  it("never prefers dist for path installs — edited source must win", async () => {
    const rootDir = await writePrebuiltPlugin("bb-plugin-pathsrc");
    const entry = await service.installPath(rootDir);
    expect(entry.status).toBe("error");
    expect(entry.statusDetail).toContain("source must not load");
  });

  it("pre-1.0: falls back to source when the dist SDK version differs within major 0", async () => {
    const rootDir = await writePrebuiltPlugin("bb-plugin-minordist", {
      sdkMajor: PLUGIN_SDK_MAJOR,
      sdkVersion: `${PLUGIN_SDK_MAJOR}.999.0`,
    });
    upsertInstalledPlugin(db, {
      ...gitPersistence("https://github.com/acme/bb-plugin-minordist", "v1"),
      id: "minordist",
      source: "git:github.com/acme/bb-plugin-minordist@v1",
      rootDir,
      version: "0.1.0",
      enabled: true,
    });
    await service.reload("minordist");

    const entry = service.list().find((plugin) => plugin.id === "minordist");
    expect(entry?.status).toBe("error");
    expect(entry?.statusDetail).toContain("source must not load");
  });

  it("falls back to source when the dist meta's SDK major mismatches", async () => {
    const rootDir = await writePrebuiltPlugin("bb-plugin-staledist", {
      sdkMajor: 999,
      sdkVersion: "999.0.0",
    });
    upsertInstalledPlugin(db, {
      ...gitPersistence("https://github.com/acme/bb-plugin-staledist", "v1"),
      id: "staledist",
      source: "git:github.com/acme/bb-plugin-staledist@v1",
      rootDir,
      version: "0.1.0",
      enabled: true,
    });
    await service.reload("staledist");

    const entry = service.list().find((plugin) => plugin.id === "staledist");
    expect(entry?.status).toBe("error");
    expect(entry?.statusDetail).toContain("source must not load");
  });
});
