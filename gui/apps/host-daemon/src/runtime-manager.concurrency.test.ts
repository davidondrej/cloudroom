import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentRuntime } from "@cloudroom/agent-runtime";
import type { HostDaemonInjectedSkillSource } from "@cloudroom/host-daemon-contract";
import {
  WorkspaceError,
  type HostWorkspace,
  type ProvisionWorkspaceArgs,
} from "@cloudroom/host-workspace";
import {
  createDeferredPromise,
  makeWorkspaceMergeBase,
  makeWorkspaceStatus,
} from "@cloudroom/test-helpers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeManager } from "./runtime-manager.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeSkill(
  dataDir: string,
  name: string,
  body: string,
): Promise<Extract<HostDaemonInjectedSkillSource, { kind: "workspace-path" }>> {
  const root = path.join(dataDir, "skills", name);
  await fs.mkdir(root, { recursive: true });
  const filePath = path.join(root, "SKILL.md");
  await fs.writeFile(
    filePath,
    `---\nname: ${name}\ndescription: Test skill ${name}\n---\n\n${body}\n`,
    "utf8",
  );
  return {
    kind: "workspace-path",
    sourceType: "project",
    name,
    description: `Test skill ${name}`,
    sourceRootPath: root,
    skillFilePath: filePath,
  };
}

function makeFakeWorkspace(workspacePath: string): HostWorkspace {
  const status = makeWorkspaceStatus({ mergeBase: makeWorkspaceMergeBase() });
  return {
    path: workspacePath,
    isGitRepo: true,
    isWorktree: false,
    getDefaultBranch: vi.fn(async () => "main"),
    getCurrentBranch: vi.fn(async () => "main"),
    getHeadSha: vi.fn(async () => "sha-1"),
    getLocalStateFingerprint: vi.fn(async () => "local-1"),
    getSharedGitRefsFingerprint: vi.fn(async () => "refs-1"),
    getAdditionalWorkspaceWriteRoots: vi.fn(async () => []),
    getStatus: vi.fn(async () => status),
    getDiff: vi.fn(async () => ({
      diff: "",
      truncated: false,
      shortstat: "",
      files: "",
      mergeBaseRef: null,
    })),
    diffFiles: vi.fn(async () => ({
      files: [],
      shortstat: "",
      mergeBaseRef: null,
      truncated: false,
    })),
    diffPatch: vi.fn(async () => []),
    getPullRequest: vi.fn(async () => ({ outcome: "none" as const })),
    runPullRequestAction: vi.fn(async () => undefined),
    commit: vi.fn(async () => ({
      commitSha: "sha-1",
      commitSubject: "commit",
    })),
  };
}

function makeFakeRuntime(): AgentRuntime & {
  shutdown: ReturnType<typeof vi.fn<() => Promise<void>>>;
} {
  return {
    ensureProvider: vi.fn(async () => undefined),
    startThread: vi.fn(async () => ({ providerThreadId: "p-1" })),
    prepareThreadRewind: vi.fn(async () => ({ providerThreadId: "p-1" })),
    discardThreadRewind: vi.fn(async () => undefined),
    resumeThread: vi.fn(async () => ({ providerThreadId: "p-1" })),
    runTurn: vi.fn(async () => undefined),
    steerTurn: vi.fn(async () => ({ status: "steered" as const })),
    stopThread: vi.fn(async () => ({ providerCheckpointId: null })),
    clearThreadGoal: vi.fn(async () => ({ cleared: true })),
    setThreadGoal: vi.fn(async () => undefined),
    renameThread: vi.fn(async () => undefined),
    archiveThread: vi.fn(async () => undefined),
    unarchiveThread: vi.fn(async () => undefined),
    listModels: vi.fn(async () => ({ models: [], selectedOnlyModels: [] })),
    providerHealth: vi.fn(async () => ({ supported: false as const })),
    providerUsage: vi.fn(async () => ({ supported: false as const })),
    providerInstallationStatus: vi.fn(async () => {
      throw new Error("unused");
    }),
    providerInstallationRun: vi.fn(async () => {
      throw new Error("unused");
    }),
    listRunningProviders: vi.fn(() => []),
    getActiveTurnId: () => null,
    waitForActiveTurn: async () => null,
    getProviderSession: () => null,
    reapIdleProviderSessions: vi.fn(async () => ({ reapedSessions: [] })),
    hasThread: () => false,
    getLiveThreadIds: () => [],
    hasOpenBackgroundWork: () => false,
    shutdown: vi.fn(async () => undefined),
  };
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("RuntimeManager slot concurrency invariants (Goal 1)", () => {
  it("serializes concurrent catalog H2 upgrades behind pending H1 creation without duplicating provisions or leaking runtimes", async () => {
    const dataDir = await makeTempDir("room-runtime-h1-h2-");
    const skillH1 = await writeSkill(dataDir, "alpha", "version-1");
    const skillH2 = await writeSkill(dataDir, "beta", "version-2");

    const h1Started = createDeferredPromise<void>();
    const releaseH1 = createDeferredPromise<void>();
    const h2Started = createDeferredPromise<void>();
    const releaseH2 = createDeferredPromise<void>();
    let provisionCall = 0;

    const provisionWorkspace = vi.fn(
      async (args: ProvisionWorkspaceArgs): Promise<HostWorkspace> => {
        provisionCall += 1;
        if (provisionCall === 1) {
          h1Started.resolve();
          await releaseH1.promise;
        } else if (provisionCall === 2) {
          h2Started.resolve();
          await releaseH2.promise;
        }
        return makeFakeWorkspace(args.path);
      },
    );

    const createdRuntimes: Array<ReturnType<typeof makeFakeRuntime>> = [];
    const createRuntime = vi.fn(() => {
      const rt = makeFakeRuntime();
      createdRuntimes.push(rt);
      return rt;
    });

    const manager = new RuntimeManager({
      dataDir,
      provisionWorkspace,
      createRuntime,
    });

    const h1Promise = manager.ensureEnvironment({
      environmentId: "env-race",
      workspacePath: "/tmp/env-race",
      injectedSkillSources: [skillH1],
    });
    await h1Started.promise;

    const h2CallerA = manager.ensureEnvironment({
      environmentId: "env-race",
      workspacePath: "/tmp/env-race",
      injectedSkillSources: [skillH2],
    });
    const h2CallerB = manager.ensureEnvironment({
      environmentId: "env-race",
      workspacePath: "/tmp/env-race",
      injectedSkillSources: [skillH2],
    });

    releaseH1.resolve();
    const h1Entry = await h1Promise;
    await h2Started.promise;
    releaseH2.resolve();

    const [entryA, entryB] = await Promise.all([h2CallerA, h2CallerB]);

    expect(provisionWorkspace).toHaveBeenCalledTimes(2);
    expect(createRuntime).toHaveBeenCalledTimes(2);
    expect(createdRuntimes).toHaveLength(2);
    expect(entryA).toBe(entryB);
    expect(entryA).not.toBe(h1Entry);
    expect(manager.get("env-race")).toBe(entryA);

    const currentRuntime = manager.get("env-race")?.runtime;
    for (const rt of createdRuntimes) {
      expect(rt.shutdown).toHaveBeenCalledTimes(rt === currentRuntime ? 0 : 1);
    }
  });

  it("ignores a superseded creation finishing late without clearing newer state, and cancelEnvironmentProvision still aborts the live one", async () => {
    const firstStarted = createDeferredPromise<void>();
    const finishFirstLate = createDeferredPromise<void>();
    const secondStarted = createDeferredPromise<void>();
    let firstSignal: AbortSignal | undefined;
    let secondSignal: AbortSignal | undefined;
    let callCount = 0;

    const provisionWorkspace = vi.fn(
      async (args: ProvisionWorkspaceArgs): Promise<HostWorkspace> => {
        callCount += 1;
        if (callCount === 1) {
          firstSignal = args.signal;
          firstStarted.resolve();
          await finishFirstLate.promise;
          return makeFakeWorkspace(args.path);
        }
        secondSignal = args.signal;
        secondStarted.resolve();
        await new Promise<void>((_resolve, reject) => {
          args.signal?.addEventListener(
            "abort",
            () => reject(args.signal?.reason),
            { once: true },
          );
        });
        return makeFakeWorkspace(args.path);
      },
    );

    const createdRuntimes: Array<ReturnType<typeof makeFakeRuntime>> = [];
    const manager = new RuntimeManager({
      provisionWorkspace,
      createRuntime: vi.fn(() => {
        const rt = makeFakeRuntime();
        createdRuntimes.push(rt);
        return rt;
      }),
    });

    const firstEnsure = manager
      .ensureEnvironment({
        environmentId: "env-superseded",
        workspacePath: "/tmp/env-superseded",
      })
      .catch((error: unknown) => error);
    await firstStarted.promise;

    await expect(
      manager.cancelEnvironmentProvision({ environmentId: "env-superseded" }),
    ).resolves.toEqual({ aborted: true });
    expect(firstSignal?.aborted).toBe(true);

    const secondEnsure = manager
      .ensureEnvironment({
        environmentId: "env-superseded",
        workspacePath: "/tmp/env-superseded",
      })
      .catch((error: unknown) => error);
    await secondStarted.promise;
    expect(secondSignal?.aborted).toBe(false);

    finishFirstLate.resolve();
    const firstOutcome = await firstEnsure;
    expect(firstOutcome).toBeInstanceOf(WorkspaceError);
    expect((firstOutcome as WorkspaceError).code).toBe("provision_cancelled");

    await expect(
      manager.cancelEnvironmentProvision({ environmentId: "env-superseded" }),
    ).resolves.toEqual({ aborted: true });
    expect(secondSignal?.aborted).toBe(true);
    const secondOutcome = await secondEnsure;
    expect(secondOutcome).toBeInstanceOf(WorkspaceError);
    expect((secondOutcome as WorkspaceError).code).toBe("provision_cancelled");

    expect(manager.get("env-superseded")).toBeUndefined();
    for (const rt of createdRuntimes) {
      expect(rt.shutdown).toHaveBeenCalledTimes(1);
    }
  });

  it("shuts down a runtime created by a forgotten generation that finishes after a newer generation is already ready", async () => {
    const firstStarted = createDeferredPromise<void>();
    const finishFirstLate = createDeferredPromise<void>();
    let callCount = 0;

    const provisionWorkspace = vi.fn(
      async (args: ProvisionWorkspaceArgs): Promise<HostWorkspace> => {
        callCount += 1;
        if (callCount === 1) {
          firstStarted.resolve();
          await finishFirstLate.promise;
        }
        return makeFakeWorkspace(args.path);
      },
    );

    const createdRuntimes: Array<ReturnType<typeof makeFakeRuntime>> = [];
    const manager = new RuntimeManager({
      provisionWorkspace,
      createRuntime: vi.fn(() => {
        const rt = makeFakeRuntime();
        createdRuntimes.push(rt);
        return rt;
      }),
    });

    const firstEnsure = manager.ensureEnvironment({
      environmentId: "env-forget-race",
      workspacePath: "/tmp/env-forget-race",
    });
    await firstStarted.promise;
    const forgetPromise = manager.forgetEnvironment("env-forget-race");

    const secondEntry = await manager.ensureEnvironment({
      environmentId: "env-forget-race",
      workspacePath: "/tmp/env-forget-race",
    });
    expect(manager.get("env-forget-race")).toBe(secondEntry);

    finishFirstLate.resolve();
    const firstEntry = await firstEnsure;
    await forgetPromise;

    expect(manager.get("env-forget-race")).toBe(secondEntry);
    expect(firstEntry.runtime.shutdown).toHaveBeenCalledTimes(1);
    expect(secondEntry.runtime.shutdown).not.toHaveBeenCalled();
  });

  it.each(["failed", "cancelled"] as const)(
    "registers the retry entry in the live slot when a different-catalog waiter retries after a %s creation",
    async (mode) => {
      const dataDir = await makeTempDir(`room-runtime-orphan-${mode}-`);
      const skillH1 = await writeSkill(dataDir, "alpha", "v1");
      const skillH2 = await writeSkill(dataDir, "beta", "v2");

      const firstStarted = createDeferredPromise<void>();
      const firstGate = createDeferredPromise<void>();
      const secondStarted = createDeferredPromise<void>();
      const secondGate = createDeferredPromise<void>();
      let provisions = 0;

      const createdRuntimes: Array<ReturnType<typeof makeFakeRuntime>> = [];
      const manager = new RuntimeManager({
        dataDir,
        createRuntime: vi.fn(() => {
          const rt = makeFakeRuntime();
          createdRuntimes.push(rt);
          return rt;
        }),
        provisionWorkspace: vi.fn(async (args: ProvisionWorkspaceArgs) => {
          provisions += 1;
          if (provisions === 1) {
            firstStarted.resolve();
            args.signal?.addEventListener(
              "abort",
              () => firstGate.reject(args.signal?.reason),
              { once: true },
            );
            await firstGate.promise;
            return makeFakeWorkspace(args.path);
          }
          secondStarted.resolve();
          await secondGate.promise;
          return makeFakeWorkspace(args.path);
        }),
      });

      const callerA = manager
        .ensureEnvironment({
          environmentId: "env-orphan",
          workspacePath: "/tmp/env-orphan",
          injectedSkillSources: [skillH1],
        })
        .catch((err: unknown) => err);
      await firstStarted.promise;

      const callerB = manager.ensureEnvironment({
        environmentId: "env-orphan",
        workspacePath: "/tmp/env-orphan",
        injectedSkillSources: [skillH2],
      });
      await Promise.resolve();
      await Promise.resolve();

      if (mode === "failed") {
        firstGate.reject(new Error("boom"));
      } else {
        await manager.cancelEnvironmentProvision({
          environmentId: "env-orphan",
        });
      }

      await secondStarted.promise;
      secondGate.resolve();

      expect(await callerA).toBeInstanceOf(Error);
      const entryB = await callerB;
      expect(manager.get("env-orphan")).toBe(entryB);
      expect(manager.listLoadedEnvironments()).toEqual([
        { environmentId: "env-orphan" },
      ]);

      // A third caller requesting H2 reuses entryB without a third provision.
      const entryC = await manager.ensureEnvironment({
        environmentId: "env-orphan",
        workspacePath: "/tmp/env-orphan",
        injectedSkillSources: [skillH2],
      });
      expect(entryC).toBe(entryB);
      expect(provisions).toBe(2);
      expect(createdRuntimes).toHaveLength(1);

      await manager.shutdownAll();
      expect(createdRuntimes[0]?.shutdown).toHaveBeenCalledTimes(1);
    },
  );

  it("handles forgetEnvironment while a waiter is queued on a pending creation without leaking runtimes", async () => {
    const firstStarted = createDeferredPromise<void>();
    const releaseFirst = createDeferredPromise<void>();
    let provisions = 0;

    const createdRuntimes: Array<ReturnType<typeof makeFakeRuntime>> = [];
    const manager = new RuntimeManager({
      createRuntime: vi.fn(() => {
        const rt = makeFakeRuntime();
        createdRuntimes.push(rt);
        return rt;
      }),
      provisionWorkspace: vi.fn(async (args: ProvisionWorkspaceArgs) => {
        provisions += 1;
        if (provisions === 1) {
          firstStarted.resolve();
          await releaseFirst.promise;
        }
        return makeFakeWorkspace(args.path);
      }),
    });

    const callerA = manager.ensureEnvironment({
      environmentId: "env-forget-waiter",
      workspacePath: "/tmp/env-forget-waiter",
    });
    await firstStarted.promise;

    const waiter = manager.ensureEnvironment({
      environmentId: "env-forget-waiter",
      workspacePath: "/tmp/env-forget-waiter",
    });
    const forgetting = manager.forgetEnvironment("env-forget-waiter");

    releaseFirst.resolve();
    const [entryA, entryWaiter] = await Promise.all([callerA, waiter]);
    await forgetting;

    expect(entryA.runtime.shutdown).toHaveBeenCalledTimes(1);
    expect(entryWaiter).not.toBe(entryA);
    expect(manager.get("env-forget-waiter")).toBe(entryWaiter);

    await manager.shutdownAll();
    for (const rt of createdRuntimes) {
      expect(rt.shutdown).toHaveBeenCalledTimes(1);
    }
  });

  it("serializes workspace refresh through the slot without mutating a forgotten entry", async () => {
    const initialWs = makeFakeWorkspace("/tmp/env-ws");
    const refreshedWs = makeFakeWorkspace("/tmp/env-ws");
    const refreshStarted = createDeferredPromise<void>();
    const releaseRefresh = createDeferredPromise<void>();
    let provisionCount = 0;

    const manager = new RuntimeManager({
      createRuntime: () => makeFakeRuntime(),
      provisionWorkspace: vi.fn(async () => {
        provisionCount += 1;
        if (provisionCount === 1) return initialWs;
        refreshStarted.resolve();
        await releaseRefresh.promise;
        return refreshedWs;
      }),
    });

    const entry = await manager.ensureEnvironment({
      environmentId: "env-ws",
      workspacePath: "/tmp/env-ws",
    });
    expect(entry.workspace).toBe(initialWs);

    // Two concurrent refreshes deduplicate onto one provision call.
    const r1 = manager.refreshEnvironmentWorkspace({
      environmentId: "env-ws",
      provision: { path: "/tmp/env-ws" },
      workspacePath: "/tmp/env-ws",
    });
    const r2 = manager.refreshEnvironmentWorkspace({
      environmentId: "env-ws",
      provision: { path: "/tmp/env-ws" },
      workspacePath: "/tmp/env-ws",
    });
    await refreshStarted.promise;

    // Forgetting before refresh commits prevents mutating the detached entry.
    await manager.forgetEnvironment("env-ws");
    releaseRefresh.resolve();

    const [ws1, ws2] = await Promise.all([r1, r2]);
    expect(ws1).toBe(refreshedWs);
    expect(ws2).toBe(refreshedWs);
    expect(provisionCount).toBe(2);
    expect(entry.workspace).toBe(initialWs);
    expect(manager.get("env-ws")).toBeUndefined();
  });
});
