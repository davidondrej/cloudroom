import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandDispatchError } from "./command-dispatch-support.js";
import { removeHostPath } from "./command-handlers/path-mutations.js";
import { acquireDaemonLock, DAEMON_LOCK_FILE_NAME } from "./lock.js";
import { PluginHostManager } from "./plugin-host-manager.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { force: true, recursive: true });
    }
  }
});

describe("Review 2 gap coverage", () => {
  it("removes a directory recursively via host.remove_path when rootPath is omitted and refuses filesystem root", async () => {
    const base = await makeTempDir("remove-path-no-root-");
    const targetDir = path.join(base, "nested", "folder");
    await fs.mkdir(path.join(targetDir, "sub"), { recursive: true });
    await fs.writeFile(path.join(targetDir, "sub", "item.txt"), "ok", "utf8");

    const result = await removeHostPath({
      path: targetDir,
      recursive: true,
      type: "host.remove_path",
    });

    expect(result).toEqual({ ok: true });
    await expect(fs.access(targetDir)).rejects.toThrow();

    const fsRoot = path.parse(base).root;
    await expect(
      removeHostPath({
        path: fsRoot,
        recursive: true,
        type: "host.remove_path",
      }),
    ).rejects.toBeInstanceOf(CommandDispatchError);
  });

  it("prunes the plugin slot after an idle exit and after an unexpected worker exit", async () => {
    const dataDir = await makeTempDir("plugin-slot-prune-");
    const artifactSource = Buffer.from(
      `const anySchema = { "~standard": { validate(value) { return { value }; } } };
      export default {
        experimental_apiVersion: 1,
        contract: {
          ping: { input: anySchema, output: anySchema },
          crash: { input: anySchema, output: anySchema },
        },
        handlers: {
          async ping() { return { pong: true }; },
          async crash() {
            setTimeout(() => process.exit(1), 5);
            await new Promise(() => {});
          },
        },
      };`,
      "utf8",
    );
    const digest = createHash("sha256").update(artifactSource).digest("hex");
    const makeDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const onWorkerExit = vi.fn();
    const idleStopped = makeDeferred<void>();
    const crashExited = makeDeferred<{
      generation: string;
      pluginId: string;
    }>();

    const manager = new PluginHostManager({
      dataDir,
      fetchArtifact: async () => artifactSource,
      logger: {
        debug: vi.fn(),
        info: vi.fn((_fields: unknown, message?: string) => {
          if (message === "Host plugin worker stopped") {
            idleStopped.resolve();
          }
        }),
        warn: vi.fn(),
      },
      onWorkerExit: (event) => {
        onWorkerExit(event);
        crashExited.resolve(event);
      },
      shellEnv: () => ({}),
      workerIdleTimeoutMs: 60,
    });

    try {
      const response = await manager.call({
        artifact: {
          byteLength: artifactSource.byteLength,
          digest,
        },
        callId: "call-1",
        contributedEnv: [],
        generation: "gen-1",
        input: {},
        method: "ping",
        pluginId: "demo-plugin",
        timeoutMs: 10_000,
        type: "plugin.host.call",
      });
      expect(response).toEqual({ output: { pong: true } });

      const slots = Reflect.get(manager, "slots") as Map<
        string,
        {
          mutationTail?: Promise<void>;
          worker?: { closed: Promise<void> } | null;
        }
      >;
      expect(slots.has("demo-plugin")).toBe(true);

      // 1. Clean idle shutdown prunes the slot back to empty.
      await idleStopped.promise;
      await slots.get("demo-plugin")?.mutationTail;
      await Promise.resolve();
      expect(slots.size).toBe(0);

      // 2. Unexpected worker crash notifies onWorkerExit and prunes the slot.
      await expect(
        manager.call({
          artifact: {
            byteLength: artifactSource.byteLength,
            digest,
          },
          callId: "call-2",
          contributedEnv: [],
          generation: "gen-2",
          input: {},
          method: "crash",
          pluginId: "crash-plugin",
          timeoutMs: 10_000,
          type: "plugin.host.call",
        }),
      ).rejects.toThrow();

      const exitEvent = await crashExited.promise;
      expect(exitEvent).toEqual({
        generation: "gen-2",
        pluginId: "crash-plugin",
      });
      expect(onWorkerExit).toHaveBeenCalledTimes(1);
      await slots.get("crash-plugin")?.worker?.closed;
      await slots.get("crash-plugin")?.mutationTail;
      await Promise.resolve();
      expect(slots.size).toBe(0);
    } finally {
      await manager.shutdown();
    }
  });

  it("does not throw or touch a new holder's lock when release runs after failed re-acquire", async () => {
    const dataDir = await makeTempDir("lock-reacquire-fail-");
    const lockFilePath = path.join(dataDir, DAEMON_LOCK_FILE_NAME);
    const lockDirPath = `${lockFilePath}.lock`;

    let lostResolve!: (err: unknown) => void;
    const lostPromise = new Promise<unknown>((resolve) => {
      lostResolve = resolve;
    });

    const releaseFirst = await acquireDaemonLock(dataDir, {
      logger: { error: vi.fn(), warn: vi.fn() },
      onLockLost: (err) => lostResolve(err),
      retries: 1,
      retryIntervalMs: 50,
      staleMs: 2_000,
    });

    // Simulate the first daemon's lock disappearing and a second live daemon claiming it.
    await fs.rm(lockDirPath, { force: true, recursive: true });
    await fs.mkdir(lockDirPath);
    const keepContenderFresh = setInterval(() => {
      const now = new Date();
      try {
        fsSync.utimesSync(lockDirPath, now, now);
      } catch {
        // Ignore cleanup races after test teardown.
      }
    }, 100);
    keepContenderFresh.unref();

    try {
      const lostErr = await lostPromise;
      expect(lostErr).toMatchObject({ code: "ELOCKED" });

      // Calling the first holder's release after failed re-acquire must be a safe no-op
      // and must leave the second live daemon's lock directory intact.
      await expect(releaseFirst()).resolves.toBeUndefined();
      await expect(fs.stat(lockDirPath)).resolves.toBeDefined();
    } finally {
      clearInterval(keepContenderFresh);
    }
  }, 15_000);
});
