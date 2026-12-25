import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cloudroomCommands,
  cloudroomThreads,
  environments,
  type EnvironmentRow,
  getEnvironment,
  getLatestStoredThreadEventOfTypes,
  getThread,
  listQueuedThreadMessages,
  listQuietOpenEnvironments,
  threads,
} from "@cloudroom/db";
import {
  createStandaloneBuiltinCompactCommandInput,
  encodeClientTurnRequestIdNumber,
  threadScope,
} from "@cloudroom/domain";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import type { CloudroomClient } from "../../src/services/cloudroom/client.js";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { saveTeleportProgress } from "../../src/services/cloudroom/store.js";
import { teleports } from "../../src/services/cloudroom/teleport.js";
import {
  parkEmptiedWorktree,
  parkQuietWorktree,
  refreshProviderRetirement,
  requestEnvironmentRemoval,
  restoreParkedWorktree,
  startTeleportedWorktreeWait,
  sweepProviderEnvironment,
  sweepProviderLifecycles,
  worktreeRebuiltNote,
  worktreeRebuiltNoteSent,
} from "../../src/services/environments/environment-engine.js";
import { runLowDiskWorktreeCleanup } from "../../src/services/environments/low-disk-cleanup.js";
import { saveWorktreeWork } from "../../src/services/environments/worktree-work.js";
import { handleUpdateEnvironmentDirectoryToolCall } from "../../src/services/threads/thread-environment-directory.js";
import { requireThreadCommandEnvironment } from "../../src/services/threads/thread-command-environment.js";
import { finalizeStoppedThread } from "../../src/services/threads/thread-lifecycle.js";
import { setPluginEnvironmentProviderBridge } from "../../src/services/plugins/plugin-environment-provider-registry.js";
import { createThreadFromRequest } from "../../src/services/threads/thread-create.js";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import {
  listQueuedThreadCommands,
  registerTestHostRpcCapture,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import { textInput } from "../helpers/prompt-input.js";
import {
  seedEnvironment,
  seedEvent,
  seedHostSession,
  seedPrimaryHost,
  seedProjectWithSource,
  seedThread,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" }).toString();

async function installWorktreeProvider(h: TestAppHarness, repo: string) {
  const root = join(h.config.dataDir, "bb-plugin-fake-worktree");
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      name: "bb-plugin-fake-worktree",
      version: "0.1.0",
      type: "module",
      bb: {
        name: "fake-worktree",
        description: "Worktree fixture",
        branding: { icon: "Zap" },
        server: "./server.js",
      },
    }),
  );
  await writeFile(join(root, "server.js"), "export default function () {}");
  expect((await h.pluginService.installPath(root)).status).toBe("running");
  const provider = {
    loseNextRemoveAck: false,
    busyNextRemove: false,
    createGate: Promise.resolve(),
    failNextCreate: false,
    removed: [] as (string | null)[],
  };
  h.pluginService.getApi("fake-worktree")!.experimental_environments.register({
    id: "git-worktree",
    displayName: "Worktree",
    description: "Worktree fixture",
    icon: "FolderGit",
    create: async (context) => {
      await provider.createGate;
      if (provider.failNextCreate) {
        provider.failNextCreate = false;
        return { status: "failed", message: "disk is full" };
      }
      const path = join(repo, "..", context.pathKey);
      const branch =
        context.previous?.environment.branchName ?? context.suggestedBranchName;
      const exists =
        git(repo, "branch", "--list", branch).trim() !== "";
      git(repo, "worktree", "add", "-q", ...(exists ? [path, branch] : ["-b", branch, path]));
      return { status: "created", path, ownsPath: true };
    },
    remove: async (context) => {
      provider.removed.push(context.path);
      if (existsSync(context.path!))
        git(repo, "worktree", "remove", "--force", context.path!);
      if (provider.loseNextRemoveAck) {
        provider.loseNextRemoveAck = false;
        throw new Error("Lost the removal acknowledgement");
      }
      if (provider.busyNextRemove) {
        // Windows: another process still holds the emptied folder.
        provider.busyNextRemove = false;
        mkdirSync(context.path!);
        throw new Error("EBUSY: resource busy or locked, rmdir");
      }
      return { status: "removed" };
    },
  });
  return provider;
}

async function withWorktree(
  run: (args: {
    h: TestAppHarness;
    repo: string;
    tree: string;
    provider: Awaited<ReturnType<typeof installWorktreeProvider>>;
    host: { id: string };
    session: { id: string };
    project: { id: string };
    environment: { id: string };
    thread: { id: string };
    archive: () => void;
  }) => Promise<void>,
  options: { detached?: boolean } = {},
) {
  const base = mkdtempSync(join(tmpdir(), "worktree-park-"));
  try {
    await withTestHarness(async (h) => {
      setPluginEnvironmentProviderBridge(h.pluginService.environmentProviders);
      const repo = join(base, "repo");
      const tree = join(base, "thr_task-1");
      execFileSync("git", ["init", "-q", repo]);
      writeFileSync(join(repo, ".gitignore"), "private/\n");
      git(repo, "add", ".");
      git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
      git(repo, "worktree", "add", "-q", ...(options.detached ? ["--detach", tree] : ["-b", "room/task", tree]));
      writeFileSync(join(tree, "draft.txt"), "draft");
      mkdirSync(join(tree, "private"));
      writeFileSync(join(tree, "private", "plan.md"), "plan");
      const provider = await installWorktreeProvider(h, repo);

      const { host, session } = seedHostSession(h.deps);
      seedPrimaryHost(h.deps, host.id);
      const { project } = seedProjectWithSource(h.deps, { hostId: host.id, path: repo });
      const environment = seedEnvironment(h.deps, {
        hostId: host.id,
        projectId: project.id,
        path: tree,
        environmentProviderId: "git-worktree",
        environmentProviderPluginId: "fake-worktree",
        environmentProviderInstanceKey: "thr_task-1",
        branchName: options.detached ? null : "room/task",
      });
      const thread = seedThread(h.deps, {
        projectId: project.id,
        environmentId: environment.id,
        status: "idle",
      });
      await run({
        h,
        repo,
        tree,
        provider,
        host,
        session,
        project,
        environment,
        thread,
        archive: () =>
          h.db.update(threads).set({ archivedAt: Date.now() }).where(eq(threads.id, thread.id)).run(),
      });
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

it("parks an archived thread's worktree and brings it back with its unfinished work", () =>
  withWorktree(async ({ h, repo, tree, environment, thread, archive }) => {
    archive();
    await sweepProviderLifecycles(h.deps);
    expect(existsSync(tree)).toBe(false);
    expect(git(repo, "show", "room/task:draft.txt")).toBe("draft");
    expect(getEnvironment(h.db, environment.id)).toMatchObject({
      status: "ready",
      path: tree,
      parkedAt: expect.any(Number),
    });
    const parked = await h.app.request(
      `/api/v1/environments/${environment.id}`,
    );
    expect((await parked.json()).lifecycle.phase).toBe("parked");
    await sweepProviderLifecycles(h.deps);
    expect(getEnvironment(h.db, environment.id)?.parkedAt).not.toBeNull();

    const unarchived = await h.app.request(`/api/v1/threads/${thread.id}/unarchive`, {
      method: "POST",
    });
    expect(unarchived.status).toBe(200);
    await restoreParkedWorktree(h.deps, thread.id, environment.id);
    expect(git(tree, "status", "--porcelain")).toBe("?? draft.txt\n");
    expect(readFileSync(join(tree, "private", "plan.md"), "utf8")).toBe("plan");
    expect(getEnvironment(h.db, environment.id)?.parkedAt).toBeNull();
  }));

it("keeps an archived thread's worktree with over 200 MB of its own ignored files, until the thread is deleted (#3706)", () =>
  withWorktree(async ({ h, tree, provider, environment, thread, archive }) => {
    writeFileSync(join(tree, ".gitignore"), "private/\ndata/\n");
    mkdirSync(join(tree, "data"));
    writeFileSync(join(tree, "data", "out.bin"), "");
    truncateSync(join(tree, "data", "out.bin"), 201e6);
    const warn = vi.spyOn(h.deps.logger, "warn");
    const tooBig = () =>
      warn.mock.calls.filter((call) => String(call[1]).includes("200 MB"));
    archive();
    await sweepProviderLifecycles(h.deps);
    // Checked again in an hour: until then a sweep reads nothing of it.
    const select = vi.spyOn(h.db, "select");
    await sweepProviderLifecycles(h.deps);
    expect(select).toHaveBeenCalledOnce(); // The bulk list alone.
    select.mockRestore();
    expect(provider.removed).toEqual([]);
    expect(existsSync(join(tree, "data", "out.bin"))).toBe(true);
    expect(tooBig()).toHaveLength(1);
    expect(getEnvironment(h.db, environment.id)).toMatchObject({
      teardownStatus: null,
      parkedAt: null,
      retireAt: expect.any(Number),
    });
    // The environment says why, until a new removal time (#3991).
    const lifecycle = async () =>
      (
        await (
          await h.app.request(`/api/v1/environments/${environment.id}`)
        ).json()
      ).lifecycle;
    expect((await lifecycle()).keepReason).toContain("over 200 MB");

    // Deleting the thread makes it due at once, and it goes for good.
    const now = Date.now();
    h.db
      .update(threads)
      .set({ deletedAt: now, storageDeletedAt: now })
      .where(eq(threads.id, thread.id))
      .run();
    finalizeStoppedThread(h.deps, { threadId: thread.id });
    const due = getEnvironment(h.db, environment.id)?.retireAt;
    expect(due).toBeLessThanOrEqual(Date.now());
    expect((await lifecycle()).keepReason).toBeUndefined();
    await sweepProviderLifecycles(h.deps);
    expect(existsSync(tree)).toBe(false);
    expect(tooBig()).toHaveLength(1);
  }));

it("logs the error and surfaces a safe keepReason when saving an archived worktree fails (#4087)", () =>
  withWorktree(async ({ h, tree, provider, environment, archive }) => {
    const gitDir = git(tree, "rev-parse", "--absolute-git-dir").trim();
    const indexLock = join(gitDir, "index.lock");
    writeFileSync(indexLock, "");
    const warn = vi.spyOn(h.deps.logger, "warn");
    archive();
    await sweepProviderLifecycles(h.deps);

    expect(provider.removed).toEqual([]);
    expect(existsSync(join(tree, "draft.txt"))).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: environment.id,
        folder: tree,
        errorCode: 128,
        errorMessage: expect.stringContaining("index.lock"),
      }),
      "Worktree kept: could not save work automatically",
    );
    const lifecycle = async () =>
      (
        await (
          await h.app.request(`/api/v1/environments/${environment.id}`)
        ).json()
      ).lifecycle;
    const reason = (await lifecycle()).keepReason;
    expect(reason).toBe(
      "Its work could not be saved automatically: Git lock file in use",
    );
    expect(reason).not.toContain(tree);

    rmSync(indexLock, { force: true });
    h.db
      .update(environments)
      .set({ retireAt: Date.now() })
      .where(eq(environments.id, environment.id))
      .run();
    await sweepProviderLifecycles(h.deps);
    expect(existsSync(tree)).toBe(false);
    expect(getEnvironment(h.db, environment.id)?.parkedAt).toEqual(
      expect.any(Number),
    );
  }));

it.each([
  ["keeps", "with untracked work"],
  ["removes", "with no work"],
])("%s a worktree its thread moves off %s (#5194)", (outcome, _work) =>
  withWorktree(async ({ h, repo, tree, provider, project, host, environment, thread }) => {
    if (outcome === "removes") rmSync(join(tree, "draft.txt"));
    const checkout = seedEnvironment(h.deps, {
      hostId: host.id,
      projectId: project.id,
      path: join(repo, "..", "checkout"),
    });
    seedTurnStarted(h.deps, {
      environmentId: environment.id,
      providerThreadId: "provider_move",
      sequence: 1,
      threadId: thread.id,
      turnId: "turn_move",
    });
    const move = () =>
      handleUpdateEnvironmentDirectoryToolCall(h.deps, {
        currentEnvironment: getEnvironment(h.db, environment.id)!,
        thread: getThread(h.db, thread.id)!,
        turnId: "turn_move",
        input: { path: checkout.path! },
      });
    // Cleanup retires the target while the move checks the worktree.
    const setTarget = (fields: Partial<typeof environments.$inferInsert>) =>
      h.db.update(environments).set(fields).where(eq(environments.id, checkout.id)).run();
    const retired = move();
    setTarget({ teardownStatus: "running" });
    expect((await retired).success).toBe(false);
    expect(getThread(h.db, thread.id)?.environmentId).toBe(environment.id);
    setTarget({ teardownStatus: null, parkedAt: Date.now() });
    // An archived thread stays on a kept worktree and works there when it comes back.
    const archived =
      outcome === "keeps"
        ? seedThread(h.deps, { projectId: project.id, environmentId: environment.id, status: "idle" })
        : null;
    if (archived !== null)
      h.db.update(threads).set({ archivedAt: Date.now() }).where(eq(threads.id, archived.id)).run();
    // A rebuild that unparks the target meanwhile only makes it usable.
    const moved = move();
    setTarget({ parkedAt: null });
    expect((await moved).success).toBe(true);
    expect(getThread(h.db, thread.id)?.environmentId).toBe(checkout.id);
    await sweepProviderLifecycles(h.deps);
    if (archived !== null) {
      const unarchived = await h.app.request(`/api/v1/threads/${archived.id}/unarchive`, { method: "POST" });
      expect(unarchived.status).toBe(200);
      const env = await requireThreadCommandEnvironment(h.deps, { thread: getThread(h.db, archived.id)! });
      expect(env).toMatchObject({ id: environment.id, path: tree, parkedAt: null });
      expect(git(tree, "status", "--porcelain")).toBe("?? draft.txt\n");
    }

    expect(existsSync(join(tree, "draft.txt"))).toBe(outcome === "keeps");
    expect(provider.removed).toEqual(outcome === "keeps" ? [] : [tree]);
    expect(getEnvironment(h.db, environment.id)?.status).toBe(
      outcome === "keeps" ? "ready" : "destroyed",
    );
  }));

it("reports a rebuild after unarchive as restoring, and a failed one as parked with its error until a retry", () =>
  withWorktree(async ({ h, tree, provider, environment, thread, archive }) => {
    archive();
    await sweepProviderLifecycles(h.deps);
    const lifecycle = async () =>
      (
        await (
          await h.app.request(`/api/v1/environments/${environment.id}`)
        ).json()
      ).lifecycle;
    let open!: () => void;
    provider.createGate = new Promise((resolve) => (open = resolve));
    provider.failNextCreate = true;
    const unarchived = await h.app.request(
      `/api/v1/threads/${thread.id}/unarchive`,
      { method: "POST" },
    );
    expect(unarchived.status).toBe(200);
    await vi.waitFor(async () =>
      expect((await lifecycle()).phase).toBe("restoring"),
    );
    open();
    const restoreError =
      "Cloudroom couldn't bring back this thread's worktree: disk is full.";
    await vi.waitFor(async () =>
      expect(await lifecycle()).toMatchObject({
        phase: "parked",
        restoreError,
      }),
    );

    // The thread's next message retries it; once active, the saved HEAD is readable.
    await restoreParkedWorktree(h.deps, thread.id, environment.id);
    expect(await lifecycle()).toEqual({
      phase: "active",
      retireAt: null,
      teardown: null,
    });
    expect(git(tree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("room/task\n");
  }));

it("keeps a rebuild's error and a removal's message apart", () =>
  withWorktree(async ({ h, provider, environment, thread, archive }) => {
    archive();
    await sweepProviderLifecycles(h.deps);
    const set = (change: Partial<EnvironmentRow>) =>
      h.db
        .update(environments)
        .set(change)
        .where(eq(environments.id, environment.id))
        .run();
    const lifecycle = async () =>
      (
        await (
          await h.app.request(`/api/v1/environments/${environment.id}`)
        ).json()
      ).lifecycle;
    // A removal that starts after a failed rebuild doesn't report the rebuild's error.
    provider.failNextCreate = true;
    await expect(
      restoreParkedWorktree(h.deps, thread.id, environment.id),
    ).rejects.toThrow("disk is full");
    expect((await lifecycle()).restoreError).toContain("disk is full");
    // A new removal time keeps it, and never shows it as why a folder is kept (#3991).
    startTeleportedWorktreeWait(h.deps, environment.id);
    expect((await lifecycle()).keepReason).toBeUndefined();
    expect(getEnvironment(h.db, environment.id)?.teardownMessage).toContain(
      "disk is full",
    );
    expect(requestEnvironmentRemoval(h.deps, environment.id)).toBe(true);
    expect((await lifecycle()).teardown).toEqual({
      status: "running",
      attempt: expect.any(Number),
    });
    // A rebuild that ends under a removal, failed or not, leaves the removal's message.
    for (const fail of [true, false]) {
      set({ teardownStatus: null, teardownMessage: null, retireAt: null });
      let open!: () => void;
      provider.createGate = new Promise((resolve) => (open = resolve));
      provider.failNextCreate = fail;
      const restore = restoreParkedWorktree(h.deps, thread.id, environment.id);
      await vi.waitFor(async () =>
        expect((await lifecycle()).phase).toBe("restoring"),
      );
      set({ teardownStatus: "failed", teardownMessage: "removal failed" });
      open();
      await (fail ? expect(restore).rejects.toThrow("disk is full") : restore);
      expect(getEnvironment(h.db, environment.id)?.teardownMessage).toBe(
        "removal failed",
      );
    }
  }));

it("restores a detached worktree's work after a removal retry", () =>
  withWorktree(
    async ({ h, tree, provider, environment, thread, archive }) => {
      provider.loseNextRemoveAck = true;
      archive();
      await sweepProviderLifecycles(h.deps);
      expect(existsSync(tree)).toBe(false);
      expect(getEnvironment(h.db, environment.id)?.teardownStatus).toBe("failed");

      h.db.update(environments).set({ retireAt: Date.now() }).where(eq(environments.id, environment.id)).run();
      await sweepProviderLifecycles(h.deps);
      expect(getEnvironment(h.db, environment.id)?.parkedAt).toEqual(expect.any(Number));

      await restoreParkedWorktree(h.deps, thread.id, environment.id);
      expect(git(tree, "status", "--porcelain")).toBe("?? draft.txt\n");
    },
    { detached: true },
  ));

it("finishes parking a worktree whose removal left its folder empty (#3333)", () =>
  withWorktree(async ({ h, tree, provider, environment, thread, archive }) => {
    provider.busyNextRemove = true;
    archive();
    await sweepProviderLifecycles(h.deps);
    expect(readdirSync(tree)).toEqual([]);
    expect(getEnvironment(h.db, environment.id)?.teardownStatus).toBe("failed");

    const retry = () =>
      h.db.update(environments).set({ retireAt: Date.now() }).where(eq(environments.id, environment.id)).run();
    // A file the holder wrote before letting go is never deleted.
    writeFileSync(join(tree, "late.txt"), "late");
    retry();
    await sweepProviderLifecycles(h.deps);
    expect(readFileSync(join(tree, "late.txt"), "utf8")).toBe("late");
    expect(getEnvironment(h.db, environment.id)?.parkedAt).toBeNull();

    rmSync(join(tree, "late.txt"));
    retry();
    await sweepProviderLifecycles(h.deps);
    expect(existsSync(tree)).toBe(false);
    expect(getEnvironment(h.db, environment.id)?.parkedAt).toEqual(expect.any(Number));
    // Nothing recursive ran after the rmdir: the provider was called only once.
    expect(provider.removed).toHaveLength(1);

    await restoreParkedWorktree(h.deps, thread.id, environment.id);
    expect(git(tree, "status", "--porcelain")).toBe("?? draft.txt\n");
  }));

it("brings back an archived thread whose removal keeps failing on its empty folder (#3483)", () =>
  withWorktree(async ({ h, tree, provider, environment, thread, archive }) => {
    provider.busyNextRemove = true;
    archive();
    await sweepProviderLifecycles(h.deps);
    expect(getEnvironment(h.db, environment.id)?.teardownStatus).toBe("failed");
    const unarchive = () =>
      h.app.request(`/api/v1/threads/${thread.id}/unarchive`, {
        method: "POST",
      });
    const setTeardown = (teardownStatus: "running" | "failed") =>
      h.db
        .update(environments)
        .set({ teardownStatus })
        .where(eq(environments.id, environment.id))
        .run();
    // A folder with files left still waits for the removal's retry.
    writeFileSync(join(tree, "late.txt"), "late");
    expect((await unarchive()).status).toBe(409);
    rmSync(join(tree, "late.txt"));
    // A retry that starts meanwhile keeps it.
    const parking = parkEmptiedWorktree(
      h.deps,
      getEnvironment(h.db, environment.id)!,
    );
    setTeardown("running");
    expect(await parking).toBe(false);
    setTeardown("failed");

    // A second click meanwhile comes back too.
    const both = await Promise.all([unarchive(), unarchive()]);
    expect(both.map((response) => response.status)).toEqual([200, 200]);
    await restoreParkedWorktree(h.deps, thread.id, environment.id);
    expect(git(tree, "status", "--porcelain")).toBe("?? draft.txt\n");
    expect(getEnvironment(h.db, environment.id)).toMatchObject({
      teardownStatus: null,
      parkedAt: null,
    });
  }));

it("finishes deleting a parked worktree, and its thread can come back", () =>
  withWorktree(async ({ h, environment, thread, archive }) => {
    archive();
    await sweepProviderLifecycles(h.deps);
    expect(getEnvironment(h.db, environment.id)?.parkedAt).toEqual(expect.any(Number));

    const deleted = await h.app.request(`/api/v1/environments/${environment.id}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);
    await sweepProviderLifecycles(h.deps);
    expect(getEnvironment(h.db, environment.id)).toMatchObject({
      status: "destroyed",
      teardownStatus: "removed",
      parkedAt: null,
    });

    const unarchived = await h.app.request(`/api/v1/threads/${thread.id}/unarchive`, {
      method: "POST",
    });
    expect(unarchived.status).toBe(200);
  }));

it("rebuilds a parked worktree for a new thread that reuses it", () =>
  withWorktree(async ({ h, tree, project, environment, archive }) => {
    archive();
    await sweepProviderLifecycles(h.deps);
    expect(existsSync(tree)).toBe(false);

    const created = await createThreadFromRequest(h.deps, {
      environment: { type: "reuse", environmentId: environment.id },
      input: textInput("Continue here"),
      model: "gpt-5",
      origin: "app",
      projectId: project.id,
      providerId: "codex",
      startedOnBehalfOf: null,
    });
    await vi.waitFor(() => {
      expect(getThread(h.db, created.id)?.environmentId).toBe(environment.id);
      expect(getEnvironment(h.db, environment.id)?.parkedAt).toBeNull();
    });
    expect(git(tree, "status", "--porcelain")).toBe("?? draft.txt\n");
  }));

it("drops a retiring worktree's removal time when a new thread starts in it (#3706)", () =>
  withWorktree(async ({ h, project, environment, archive }) => {
    archive();
    // As archive sets for a remote worktree: removal in 72 hours.
    h.db
      .update(environments)
      .set({ retireAt: Date.now() + 72 * 60 * 60_000 })
      .where(eq(environments.id, environment.id))
      .run();
    await createThreadFromRequest(h.deps, {
      environment: { type: "reuse", environmentId: environment.id },
      input: textInput("Continue here"),
      model: "gpt-5",
      origin: "app",
      projectId: project.id,
      providerId: "codex",
      startedOnBehalfOf: null,
    });
    expect(getEnvironment(h.db, environment.id)?.retireAt).toBeNull();
  }));

it("keeps a worktree whose thread comes back while an explicit removal runs", () =>
  withWorktree(
    async ({
      h,
      tree,
      provider,
      host,
      session,
      environment,
      thread,
      archive,
    }) => {
      h.db
        .update(environments)
        .set({ providerOwnsPath: true })
        .where(eq(environments.id, environment.id))
        .run();
      registerTestHostRpcCapture(h.deps, {
        hostId: host.id,
        sessionId: session.id,
        onEnvironmentHook: async () => {
          h.db
            .update(threads)
            .set({ archivedAt: null })
            .where(eq(threads.id, thread.id))
            .run();
        },
      });
      archive();
      const deleted = await h.app.request(
        `/api/v1/environments/${environment.id}`,
        { method: "DELETE" },
      );
      expect(deleted.status).toBe(200);
      await sweepProviderLifecycles(h.deps);
      expect(provider.removed).toEqual([]);
      expect(existsSync(join(tree, "draft.txt"))).toBe(true);
      expect(getEnvironment(h.db, environment.id)).toMatchObject({
        status: "ready",
        teardownStatus: null,
      });
    },
  ));

it.each([
  ["the same folder", null],
  [
    "a Windows folder in another letter case and slash direction",
    ["C:\\Work\\thr_task-1", "c:/work/THR_TASK-1"],
  ],
])(
  "keeps a worktree when another environment's live thread works in %s",
  (_label, windows) =>
    withWorktree(async ({ h, tree, provider, host, environment, archive }) => {
      const [own, other] = windows ?? [tree, tree];
      h.db
        .update(environments)
        .set({ path: own, providerOwnsPath: true })
        .where(eq(environments.id, environment.id))
        .run();
      const { project } = seedProjectWithSource(h.deps, {
        hostId: host.id,
        path: "/tmp/other-project",
      });
      const shared = seedEnvironment(h.deps, {
        hostId: host.id,
        projectId: project.id,
        path: other,
      });
      seedThread(h.deps, {
        projectId: project.id,
        environmentId: shared.id,
        status: "idle",
      });
      const warn = vi.spyOn(h.deps.logger, "warn");
      archive();
      await sweepProviderLifecycles(h.deps);
      // Project deletion asks again every 10 s; the refusal waits for its recheck.
      expect(requestEnvironmentRemoval(h.deps, environment.id)).toBe(true);
      await sweepProviderEnvironment(h.deps, environment.id);
      expect(provider.removed).toEqual([]);
      expect(
        warn.mock.calls.filter(
          (call) => call[1] === "Environment removal refused",
        ),
      ).toHaveLength(1);
      expect(git(tree, "status", "--porcelain")).toContain("draft.txt");
      expect(getEnvironment(h.db, environment.id)).toMatchObject({
        teardownStatus: null,
        parkedAt: null,
      });
    }),
);

const DAY_MS = 24 * 60 * 60_000;
/** The worktrees `parkQuietWorktrees` would pick: open, and unused for a day. */
const quietWorktrees = (h: TestAppHarness, hostId: string) =>
  listQuietOpenEnvironments(h.db, {
    hostId,
    providerId: "git-worktree",
    since: Date.now() - DAY_MS,
    limit: 5,
  });
/** Makes the thread and its worktree look last used two days ago. */
const lastUsed = (
  h: TestAppHarness,
  thread: { id: string },
  environment: { id: string },
  change: object = {},
) => {
  const updatedAt = Date.now() - 2 * DAY_MS;
  h.db.update(threads).set({ updatedAt, ...change }).where(eq(threads.id, thread.id)).run();
  h.db.update(environments).set({ updatedAt }).where(eq(environments.id, environment.id)).run();
};

it("parks an open thread's unused worktree and rebuilds it for the next message", () =>
  withWorktree(async ({ h, repo, tree, host, environment, thread }) => {
    writeFileSync(join(repo, ".gitignore"), "private/\n.env\n");
    writeFileSync(join(tree, ".gitignore"), "private/\n.env\n");
    writeFileSync(join(tree, ".env"), "SECRET=1");
    lastUsed(h, thread, environment);
    expect(quietWorktrees(h, host.id)).toEqual([environment.id]);

    expect(
      await parkQuietWorktree(h.deps, environment.id, Date.now() - DAY_MS),
    ).toBe(true);
    expect(existsSync(tree)).toBe(false);
    expect(getEnvironment(h.db, environment.id)).toMatchObject({
      status: "ready",
      teardownStatus: null,
      parkedAt: expect.any(Number),
    });
    expect(getThread(h.db, thread.id)?.archivedAt).toBeNull();
    expect(quietWorktrees(h, host.id)).toEqual([]);
    // Its open thread keeps the lifecycle sweep away: it stays parked.
    await sweepProviderLifecycles(h.deps);
    expect(getEnvironment(h.db, environment.id)?.parkedAt).not.toBeNull();
    expect(worktreeRebuiltNote(environment.id)).toBeNull();
    // The git panel says why the folder is gone.
    const status = await h.app.request(`/api/v1/environments/${environment.id}/status`);
    expect((await status.json()).failure.message).toContain("Parked");

    await restoreParkedWorktree(h.deps, thread.id, environment.id);
    expect(git(tree, "status", "--porcelain").split("\n").sort()).toEqual([
      "",
      " M .gitignore",
      "?? draft.txt",
    ]);
    expect(readFileSync(join(tree, "private", "plan.md"), "utf8")).toBe("plan");
    expect(readFileSync(join(tree, ".env"), "utf8")).toBe("SECRET=1");
    expect(worktreeRebuiltNote(environment.id)?.visibility).toBe("agent-only");
    worktreeRebuiltNoteSent(environment.id);
    expect(worktreeRebuiltNote(environment.id)).toBeNull();
    // The rebuild counts as a use: it isn't parked again right away.
    expect(quietWorktrees(h, host.id)).toEqual([]);
  }));

it("never parks a worktree that was used since it was picked", () =>
  withWorktree(async ({ h, tree, provider, host, environment, thread }) => {
    lastUsed(h, thread, environment);
    expect(quietWorktrees(h, host.id)).toEqual([environment.id]);
    // A message, terminal, fork or Teleport passes here first.
    await restoreParkedWorktree(h.deps, thread.id, environment.id);
    expect(quietWorktrees(h, host.id)).toEqual([]);
    expect(
      await parkQuietWorktree(h.deps, environment.id, Date.now() - DAY_MS),
    ).toBe(false);
    expect(provider.removed).toEqual([]);
    expect(existsSync(join(tree, "draft.txt"))).toBe(true);
  }));

it.each([
  ["was used since", { updatedAt: Date.now() }, null],
  ["is pinned", { pinnedAt: Date.now() }, null],
  ["is working", { status: "active" }, null],
  [
    "has a process running in its folder",
    {},
    (tree: string) => {
      const running = spawn("sleep", ["30"], { cwd: tree, stdio: "ignore" });
      return () => void running.kill();
    },
  ],
  [
    "has a teardown script",
    {},
    (_tree: string, hooks: string) => {
      mkdirSync(join(hooks, ".."), { recursive: true });
      writeFileSync(hooks, JSON.stringify({ version: 1, teardown: "ZXhpdA==" }));
      return () => rmSync(join(hooks, "..", ".."), { recursive: true });
    },
  ],
])("leaves the worktree of an open thread that %s", (_label, change, use) =>
  withWorktree(async ({ h, tree, provider, host, environment, thread }) => {
    lastUsed(h, thread, environment, change);
    // Where the test host's daemon would have saved this environment's hooks.
    const stop = use?.(
      tree,
      `/tmp/bb-host-data/${host.id}/environment-hooks/${environment.id}.json`,
    );
    try {
      // The database can't see a process or a script: those two are picked, then left.
      expect(quietWorktrees(h, host.id)).toEqual(use ? [environment.id] : []);
      expect(
        await parkQuietWorktree(h.deps, environment.id, Date.now() - DAY_MS),
      ).toBe(false);
    } finally {
      stop?.();
    }
    expect(provider.removed).toEqual([]);
    expect(git(tree, "status", "--porcelain")).toBe("?? draft.txt\n");
    expect(getEnvironment(h.db, environment.id)).toMatchObject({
      status: "ready",
      teardownStatus: null,
      parkedAt: null,
    });
  }),
);

it("runs the teardown hook of an archived worktree that a refused park left counted (#2517), never over a conflict (#5194)", () =>
  withWorktree(async ({ h, repo, tree, host, session, environment, archive }) => {
    h.db
      .update(environments)
      .set({ providerOwnsPath: true, teardownAttempt: 1 })
      .where(eq(environments.id, environment.id))
      .run();
    const resumeOnly: boolean[] = [];
    registerTestHostRpcCapture(h.deps, {
      hostId: host.id,
      sessionId: session.id,
      onEnvironmentHook: async (command) =>
        void resumeOnly.push(command.resumeOnly),
    });
    const as = ["-c", "user.name=t", "-c", "user.email=t@t"];
    for (const [folder, text] of [[repo, "theirs"], [tree, "ours"]]) {
      writeFileSync(join(folder, "f.txt"), text);
      git(folder, "add", "f.txt");
      git(folder, ...as, "commit", "-qm", text);
    }
    const theirs = git(repo, "branch", "--show-current").trim();
    expect(() => git(tree, ...as, "merge", "-q", theirs)).toThrow();
    archive();
    const recheck = async () => {
      h.db.update(environments).set({ retireAt: Date.now() }).where(eq(environments.id, environment.id)).run();
      await sweepProviderLifecycles(h.deps);
    };
    // A conflict keeps the folder, and its recheck never runs the hook.
    await sweepProviderLifecycles(h.deps);
    await recheck();
    expect(resumeOnly).toEqual([]);
    expect(getEnvironment(h.db, environment.id)?.teardownMessage).toBe(
      "Its work could not be saved automatically: it has unresolved conflicts",
    );
    git(tree, "merge", "--abort");
    await recheck();
    // Never sent before, so not a resume: the daemon would answer "unknown" and block removal for good.
    expect(resumeOnly).toEqual([false]);
    expect(existsSync(tree)).toBe(false);
  }));

it("drops a quiet park that a restart cut off before it removed anything, and undoes its save", () =>
  withWorktree(async ({ h, repo, tree, provider, environment }) => {
    const head = git(tree, "rev-parse", "HEAD");
    // The park saved the work, then the app quit before removing anything.
    await saveWorktreeWork(tree, join(h.config.dataDir, "worktree-notes", environment.id), "x");
    expect(git(tree, "status", "--porcelain")).toBe("");
    h.db.update(environments).set({ teardownStatus: "running" }).where(eq(environments.id, environment.id)).run();
    await sweepProviderLifecycles(h.deps);
    expect(provider.removed).toEqual([]);
    expect(git(tree, "rev-parse", "HEAD")).toBe(head);
    expect(git(tree, "status", "--porcelain")).toBe("?? draft.txt\n");
    expect(git(repo, "log", "-1", "--format=%s", "room/task")).toBe("base\n");
    expect(getEnvironment(h.db, environment.id)).toMatchObject({
      status: "ready",
      teardownStatus: null,
      parkedAt: null,
    });
  }));

it("a message that meets a failed park has it finished, then gets its folder back", () =>
  withWorktree(async ({ h, tree, provider, environment, thread }) => {
    lastUsed(h, thread, environment);
    provider.loseNextRemoveAck = true;
    expect(
      await parkQuietWorktree(h.deps, environment.id, Date.now() - DAY_MS),
    ).toBe(false);
    expect(existsSync(tree)).toBe(false);
    expect(getEnvironment(h.db, environment.id)?.teardownStatus).toBe("failed");

    // The message makes the retry due now, and the next sweep (every 10 s) runs it.
    const restoring = restoreParkedWorktree(h.deps, thread.id, environment.id);
    await sweepProviderLifecycles(h.deps);
    await restoring;
    expect(getEnvironment(h.db, environment.id)).toMatchObject({
      teardownStatus: null,
      parkedAt: null,
    });
    expect(git(tree, "status", "--porcelain")).toBe("?? draft.txt\n");
  }));

it("never finishes a failed park under a running turn, and finishes it once the turn ends (#3623)", () =>
  withWorktree(async ({ h, tree, provider, project, environment, thread }) => {
    lastUsed(h, thread, environment);
    // A park saved the work and began removing the folder, then failed.
    await saveWorktreeWork(
      tree,
      join(h.config.dataDir, "worktree-notes", environment.id),
      "x",
    );
    writeFileSync(
      `${join(h.config.dataDir, "worktree-notes", environment.id)}.removing`,
      git(tree, "rev-parse", "HEAD"),
    );
    h.db
      .update(environments)
      .set({ teardownStatus: "failed", retireAt: Date.now() - 1 })
      .where(eq(environments.id, environment.id))
      .run();
    // A turn runs there and changes files.
    h.db
      .update(threads)
      .set({ status: "active" })
      .where(eq(threads.id, thread.id))
      .run();
    writeFileSync(join(tree, "turn.txt"), "mid-turn");
    await sweepProviderLifecycles(h.deps);
    expect(provider.removed).toEqual([]);
    expect(git(tree, "status", "--porcelain")).toBe("?? turn.txt\n");
    expect(getEnvironment(h.db, environment.id)?.teardownStatus).toBe("failed");

    // The turn ended: the next message has the park finished, then gets its folder back.
    h.db
      .update(threads)
      .set({ status: "idle" })
      .where(eq(threads.id, thread.id))
      .run();
    // A thread archived during its setup stays starting: it doesn't hold the park.
    const archived = seedThread(h.deps, {
      projectId: project.id,
      environmentId: environment.id,
      status: "starting",
    });
    h.db
      .update(threads)
      .set({ archivedAt: Date.now() })
      .where(eq(threads.id, archived.id))
      .run();
    const restoring = restoreParkedWorktree(h.deps, thread.id, environment.id);
    await sweepProviderLifecycles(h.deps);
    await restoring;
    expect(provider.removed).toEqual([tree]);
    expect(readFileSync(join(tree, "turn.txt"), "utf8")).toBe("mid-turn");
    expect(getEnvironment(h.db, environment.id)).toMatchObject({
      teardownStatus: null,
      parkedAt: null,
    });
  }));

it("deletes the worktree of a thread archived during its setup, left starting (#3623)", () =>
  withWorktree(async ({ h, tree, provider, environment, thread, archive }) => {
    archive();
    h.db
      .update(threads)
      .set({ status: "starting" })
      .where(eq(threads.id, thread.id))
      .run();
    const deleted = await h.app.request(
      `/api/v1/environments/${environment.id}`,
      { method: "DELETE" },
    );
    expect(deleted.status).toBe(200);
    await sweepProviderLifecycles(h.deps);
    expect(provider.removed).toEqual([tree]);
  }));

it("refuses a message, busy or not, to an open thread whose worktree lost its Git checkout, and keeps the folder (#2876)", () =>
  withWorktree(async ({ h, tree, host, session, environment, thread }) => {
    seedThreadRuntimeState(h.deps, {
      environmentId: environment.id,
      providerThreadId: "provider-thread-1",
      threadId: thread.id,
    });
    registerTestHostRpcCapture(h.deps, {
      hostId: host.id,
      sessionId: session.id,
    });
    const send = (
      status: "idle" | "active",
      mode: "auto" | "queue-if-active" = "auto",
    ) => {
      h.db
        .update(threads)
        .set({ status })
        .where(eq(threads.id, thread.id))
        .run();
      return h.app.request(`/api/v1/threads/${thread.id}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: textInput("Keep going"), mode }),
      });
    };
    // A healthy worktree with uncommitted work still sends, and queues behind a turn.
    expect((await send("idle")).status).toBe(200);
    const submitted = () =>
      listQueuedThreadCommands(h, "turn.submit", thread.id).length;
    expect(submitted()).toBe(1);
    const behind = await send("active", "queue-if-active");
    expect((await behind.json()).delivery).toBe("queued");
    const [queued] = listQueuedThreadMessages(h.db, thread.id);
    // A compaction now runs: it holds the queued message.
    seedEvent(h.deps, {
      threadId: thread.id,
      environmentId: environment.id,
      providerThreadId: "provider-thread-1",
      sequence: 1000,
      type: "client/turn/requested",
      scope: threadScope(),
      data: {
        direction: "outbound",
        requestId: encodeClientTurnRequestIdNumber({ value: 1000 }),
        input: createStandaloneBuiltinCompactCommandInput(),
        target: { kind: "new-turn" },
        execution: {
          model: "gpt-5",
          serviceTier: "default",
          reasoningLevel: "medium",
          permissionMode: "full",
          source: "client/turn/requested",
        },
        initiator: "user",
        senderThreadId: null,
        request: { method: "turn/start", params: {} },
        source: "tell",
      },
    });

    // What was left on Windows: only dependencies, no `.git` and no files.
    for (const entry of [".git", "draft.txt", "private", ".gitignore"])
      rmSync(join(tree, entry), { recursive: true, force: true });
    mkdirSync(join(tree, "node_modules", "dep"), { recursive: true });
    const sendNow = (id = queued!.id) =>
      h.app.request(`/api/v1/threads/${thread.id}/queued-messages/${id}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "steer" }),
      });
    expect((await sendNow("qmsg_unknown")).status).toBe(404);
    for (const refused of [
      await sendNow(),
      await send("active"),
      await send("idle"),
    ]) {
      expect(refused.status).toBe(409);
      const body = await refused.json();
      expect(body.code).toBe("worktree_checkout_missing");
      expect(body.message).toContain("on branch room/task");
    }
    expect(submitted()).toBe(1);
    expect(existsSync(join(tree, "node_modules", "dep"))).toBe(true);
  }));

it("fails a queued first turn of a new thread that reuses a worktree that lost its Git checkout (#2876)", () =>
  withWorktree(async ({ h, tree, project, environment }) => {
    const created = await createThreadFromRequest(h.deps, {
      environment: { type: "reuse", environmentId: environment.id },
      input: textInput("Continue here"),
      model: "gpt-5",
      origin: "app",
      projectId: project.id,
      providerId: "codex",
      startedOnBehalfOf: null,
      sendAt: Date.now() + 60_000,
    });
    rmSync(join(tree, ".git"), { force: true });
    // Its time comes, and the drain sends it.
    await runQueuedMessageDispatch(h.deps, {
      kind: "time-reached",
      now: Date.now() + 120_000,
    });
    await vi.waitFor(() =>
      expect(getThread(h.db, created.id)?.status).toBe("error"),
    );
    const failure = getLatestStoredThreadEventOfTypes(h.db, {
      threadId: created.id,
      types: ["system/error"],
    });
    expect(JSON.parse(failure!.data)).toMatchObject({
      cause: "worktree_checkout_missing",
      detail: expect.stringContaining("on branch room/task"),
    });
    expect(listQueuedThreadCommands(h, "thread.start", created.id)).toEqual([]);
    expect(existsSync(join(tree, "draft.txt"))).toBe(true);
  }));

// Only the low-disk cleanup reads this.
vi.mock("../../src/services/environments/worktree-storage.js", async (original) => ({
  ...(await original<object>()),
  localFreeBytes: () => 10e9,
}));

it("keeps a teleported worktree for 2 days, whatever cleans up meanwhile (#4923)", () =>
  withWorktree(async ({ h, tree, host, environment, thread }) => {
    const id = "transfer", threadId = thread.id, model = "gpt-5", reasoning = "high";
    const status = { request_id: id, session_id: `cr_teleport_${id}`, files: [{ offset: 0, complete: false }] };
    vi.spyOn(cloudroom(h.deps), "followTeleport").mockReturnValue();
    vi.spyOn(cloudroom(h.deps), "teleportClient").mockResolvedValue({
      capabilities: async () => ({ teleport: true }),
      workspace: async () => ({ path: "/project" }),
      runOnVm: async () => ({ code: 4 }),
      prepareTeleport: async () => status,
      activateTeleport: async () => status,
    } as unknown as CloudroomClient);
    const input = JSON.stringify({
      id, threadId, model, reasoning, serviceTier: "default", hostId: host.id, environmentId: environment.id, workspacePath: tree,
      sessions: [{ threadId }], queued: [], queuedIds: [], stopped: true,
      manifest: { workspace: "project", files: [{ path: "draft.txt", size: 5, kind: "project" }] },
    });
    h.db.insert(cloudroomThreads).values({ threadId, coreUrl: "", startRequestId: id, model, reasoning }).run();
    h.db.insert(cloudroomCommands).values({ id, threadId, command: "teleport", input, state: "transferring", createdAt: 0 }).run();
    saveTeleportProgress(h.db, threadId, { id, owner: threadId, phase: "uploading", completed: 0, total: 1 });
    const expectKept = async () => {
      // Directly, like a cleanup queued before the takeover: the bulk sweep skips a worktree that waits.
      await sweepProviderEnvironment(h.deps, environment.id);
      expect(existsSync(tree)).toBe(true);
    };

    // Cloud took the thread over, and asks for a file that is still only here.
    teleports(h.deps).recover();
    await waitForQueuedCommand(h, ({ command }) => command.type === "thread.teleport");
    await expectKept();
    runLowDiskWorktreeCleanup(h.deps, Date.now());
    await expectKept();
    // Another thread of the folder was deleted.
    refreshProviderRetirement(h.deps, environment.id);
    await expectKept();
    // Stop.
    teleports(h.deps).abandon(threadId);
    await expectKept();
    expect(getEnvironment(h.db, environment.id)?.retireAt).toBeGreaterThan(Date.now() + 47 * 60 * 60_000);
  }));
