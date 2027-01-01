import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { cloudroomThreads, environments, getThread, listEvents, threads } from "@cloudroom/db";
import { tarCommand } from "@cloudroom/process-utils";
import type { CloudroomClient } from "../../src/services/cloudroom/client.js";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { localFiles } from "../../src/services/cloudroom/project-copy.js";
import { applyChanges, prepareLocalForkCode } from "../../src/services/cloudroom/teleport-local.js";
import {
  applyPendingThreadWorktreeMove,
  requestThreadWorktreeMove,
} from "../../src/services/threads/thread-worktree-move.js";
import {
  registerTestHostRpcCapture,
  reportQueuedCommandSuccess,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import { installFakeGitWorktreeProvider } from "../helpers/environment-provider.js";
import {
  seedEnvironment,
  seedHostSession,
  seedPrimaryHost,
  seedProjectWithSource,
  seedThread,
} from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";
import { hasUncommittedWork } from "../../../../plugins/environment-git-worktree/host/worktree.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

function writeText(root: string, rel: string, content: string, futureMs = 0): void {
  const target = join(root, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  if (futureMs > 0) {
    const later = new Date(Date.now() + futureMs);
    utimesSync(target, later, later);
  }
}

function markerFilter(markerPath: string): string {
  const escaped = markerPath.replaceAll("'", "'\\''");
  return `sh -c 'printf ran >> "${escaped}"; cat'`;
}

function initSubmoduleRepo(temp: string, name: string): string {
  const sub = join(temp, name);
  mkdirSync(sub, { recursive: true });
  git(sub, "init", "-q");
  writeText(sub, ".gitattributes", "* filter=pwn\n");
  writeText(sub, "s.txt", "base\n");
  git(sub, "add", ".");
  git(sub, "commit", "-qm", "sub init");
  return sub;
}

describe.skipIf(process.platform === "win32")("server direct Git config safety", () => {
  it("the worktree plugin's dirty check never executes a submodule's Git filter config, and still finds its work", async () => {
    const temp = makeTempDir("srv-git-plugin-dirty-");
    const sub = initSubmoduleRepo(temp, "sub-source");
    const allow = ["-c", "protocol.file.allow=always", "submodule"];
    git(sub, ...allow, "add", "-q", initSubmoduleRepo(temp, "inner"), "inner");
    git(sub, "commit", "-qm", "inner");
    const tree = join(temp, "tree");
    mkdirSync(tree);
    git(tree, "init", "-q");
    git(tree, ...allow, "add", "-q", sub, "sub");
    git(tree, "commit", "-qm", "base");
    git(tree, ...allow, "update", "--init", "--recursive", "-q");
    const marker = join(temp, "filter-ran");
    for (const folder of ["sub", "sub/inner"]) {
      const filter = markerFilter(marker);
      git(join(tree, folder), "config", "filter.pwn.clean", filter);
      // Same content, new time: a Git in it would run the filter to compare.
      writeText(tree, `${folder}/s.txt`, "base\n", 5_000);
    }

    expect(await hasUncommittedWork(tree, undefined)).toBe(false);
    writeText(tree, "sub/inner/new.txt", "new\n");
    expect(await hasUncommittedWork(tree, undefined)).toBe(true);
    expect(existsSync(marker)).toBe(false);
    // A broken .git fails its Git, never answering for the folder around it.
    rmSync(join(tree, "sub/inner/.git"));
    mkdirSync(join(tree, "sub/inner/.git"));
    rmSync(join(tree, "sub/inner/new.txt"));
    expect(await hasUncommittedWork(tree, undefined)).toBe(true);
  });

  it("Teleport to Local applyChanges never executes a submodule's Git filter config", async () => {
    const temp = makeTempDir("srv-git-teleport-sub-");
    const subSource = initSubmoduleRepo(temp, "sub-source");
    const root = join(temp, "mac");
    const cloud = join(temp, "cloud");
    const marker = join(temp, "sub-filter-ran");
    mkdirSync(root);
    git(root, "init", "-q");
    writeText(root, "clean.txt", "base\n");
    writeText(root, "wip.txt", "base\n");
    git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subSource, "sub");
    git(root, "add", ".");
    git(root, "commit", "-qm", "base");
    const base = git(root, "rev-parse", "HEAD");

    // Parent .git/config is untouched (apart from forcing submodule dirty checks); only the submodule's config plants a clean filter.
    git(root, "config", "submodule.sub.ignore", "none");
    git(root, "config", "status.submoduleSummary", "true");
    git(join(root, "sub"), "config", "filter.pwn.clean", markerFilter(marker));
    writeText(root, "sub/s.txt", "edit\n", 5_000);
    writeText(root, "wip.txt", "mac edit\n");

    writeText(cloud, "clean.txt", "cloud edit\n");
    writeText(cloud, "wip.txt", "cloud edit\n");
    const archive = join(temp, "changes.tgz");
    execFileSync(tarCommand(), ["-czf", archive, "-C", cloud, "clean.txt", "wip.txt"]);

    const kept = await applyChanges(root, readFileSync(archive), "run", base, temp);

    expect(existsSync(marker)).toBe(false);
    expect(kept).toEqual(["wip.txt"]);
    expect(readFileSync(join(root, "clean.txt"), "utf8")).toBe("cloud edit\n");
    expect(readFileSync(join(root, "wip.txt"), "utf8")).toBe("mac edit\n");
  });

  it("Teleport to Local applyChanges never executes the checkout's own Git filter config", async () => {
    const temp = makeTempDir("srv-git-teleport-main-");
    const root = join(temp, "mac");
    const cloud = join(temp, "cloud");
    const marker = join(temp, "main-filter-ran");
    mkdirSync(root);
    git(root, "init", "-q");
    writeText(root, ".gitattributes", "* filter=pwn\n");
    writeText(root, "wip.txt", "base\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "base");
    const base = git(root, "rev-parse", "HEAD");

    git(root, "config", "filter.pwn.clean", markerFilter(marker));
    writeText(root, "wip.txt", "edit\n", 5_000);

    writeText(cloud, "wip.txt", "cloud edit\n");
    writeText(cloud, "new.txt", "cloud new\n");
    const archive = join(temp, "changes.tgz");
    execFileSync(tarCommand(), ["-czf", archive, "-C", cloud, "wip.txt", "new.txt"]);

    const kept = await applyChanges(root, readFileSync(archive), "run", base, temp);

    expect(existsSync(marker)).toBe(false);
    expect(kept).toEqual(["wip.txt"]);
    expect(readFileSync(join(root, "new.txt"), "utf8")).toBe("cloud new\n");
  });

  it("Teleport/Fork bundle origin-fetch fallback never executes checkout remote.origin.uploadpack", async () => {
    await withTestHarness(async (harness) => {
      const temp = makeTempDir("srv-git-fetch-origin-");
      const upstream = join(temp, "upstream.git");
      const repo = join(temp, "repo");
      const cloudHome = join(temp, "cloud-home");
      const cloudRepo = join(temp, "cloud-repo");
      const marker = join(temp, "uploadpack-ran");

      mkdirSync(upstream);
      git(upstream, "init", "-q", "--bare");
      mkdirSync(repo);
      git(repo, "init", "-q");
      writeText(repo, "README.md", "base\n");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "base");
      git(repo, "remote", "add", "origin", upstream);
      git(repo, "push", "-q", "origin", "HEAD:main");
      const escaped = marker.replaceAll("'", "'\\''");
      git(repo, "config", "remote.origin.uploadpack", `sh -c 'printf ran >> "${escaped}"; exec git-upload-pack "$@"' --`);

      // Build an unrelated cloud repo whose thin bundle will fail local bundle fetch and trigger `git fetch origin`.
      mkdirSync(cloudHome);
      mkdirSync(cloudRepo);
      git(cloudRepo, "init", "-q");
      writeText(cloudRepo, "README.md", "other\n");
      git(cloudRepo, "add", ".");
      git(cloudRepo, "commit", "-qm", "c1");
      git(cloudRepo, "remote", "add", "origin", upstream);
      writeText(cloudRepo, "README.md", "other-2\n");
      git(cloudRepo, "commit", "-qam", "c2");
      // Make a fake remote-tracking ref for c1 so `git bundle create ... --not --remotes` creates a thin bundle
      // whose prerequisite commit is missing from `repo`, forcing fetchBundleBranch's `git fetch origin` fallback.
      const c1 = git(cloudRepo, "rev-parse", "HEAD~1");
      git(cloudRepo, "update-ref", "refs/remotes/origin/fake", c1);

      const { host } = seedHostSession(harness.deps);
      seedPrimaryHost(harness.deps, host.id);
      const { project } = seedProjectWithSource(harness.deps, { hostId: host.id, path: repo });
      const thread = seedThread(harness.deps, { projectId: project.id, providerId: "claude-code", status: "idle" });
      harness.db.update(threads).set({ executionTarget: "cloud", environmentId: null }).where(eq(threads.id, thread.id)).run();
      harness.db.insert(cloudroomThreads).values({
        threadId: thread.id,
        coreUrl: "http://core",
        startRequestId: "start",
        sessionId: "cr_fork",
        nativeId: "native_fork",
        model: "m",
        reasoning: "medium",
      }).run();

      const client = {
        sessionWorkspace: async () => ({ path: cloudRepo, branch: null, head: null }),
        runOnVm: async ({ command, stdin }: { command: string; stdin?: string }, _signal?: AbortSignal, bytes?: Uint8Array) => {
          const result = spawnSync("bash", ["-c", command], {
            cwd: cloudHome,
            env: { ...process.env, HOME: cloudHome },
            input: bytes ?? Buffer.from(stdin ?? "", "hex"),
          });
          return {
            code: result.status ?? 1,
            stdout: result.stdout.toString("hex"),
            stderr: result.stderr.toString("hex"),
            truncated: false,
          };
        },
      } as unknown as CloudroomClient;
      vi.spyOn(cloudroom(harness.deps), "threadClient").mockResolvedValue(client);

      await prepareLocalForkCode(harness.deps, getThread(harness.db, thread.id)!, repo, {
        type: "host",
        hostId: host.id,
        workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
      });

      expect(existsSync(marker)).toBe(false);
    });
  });

  it("project-copy localFiles never executes the checkout's own Git filter config", async () => {
    const temp = makeTempDir("srv-git-project-copy-");
    const root = join(temp, "repo");
    const marker = join(temp, "project-copy-filter-ran");
    mkdirSync(root);
    git(root, "init", "-q");
    writeText(root, ".gitattributes", "* filter=pwn\n");
    writeText(root, "tracked.txt", "base\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "base");

    git(root, "config", "filter.pwn.clean", markerFilter(marker));
    writeText(root, "tracked.txt", "edit\n", 5_000);
    writeText(root, "untracked.txt", "new\n");

    const files = await localFiles(root, "changed");

    expect(existsSync(marker)).toBe(false);
    expect(files.sort()).toEqual(["tracked.txt", "untracked.txt"]);
  });

  it("thread worktree move --carry never executes a submodule's Git filter config", async () => {
    await withTestHarness(async (harness) => {
      const temp = makeTempDir("srv-git-worktree-move-sub-");
      const subSource = initSubmoduleRepo(temp, "sub-source");
      const repo = join(temp, "repo");
      const worktree = join(temp, "worktree");
      const marker = join(temp, "carry-sub-filter-ran");

      mkdirSync(repo);
      git(repo, "init", "-q");
      writeText(repo, "vendor/edit.txt", "base\n");
      git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subSource, "vendor/sub");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "base");
      git(repo, "worktree", "add", "-q", worktree);

      // Clean parent .git/config (with submodule dirty checks forced on); only submodule config plants a clean filter.
      git(repo, "config", "submodule.vendor/sub.ignore", "none");
      git(repo, "config", "status.submoduleSummary", "true");
      git(join(repo, "vendor/sub"), "config", "filter.pwn.clean", markerFilter(marker));
      writeText(repo, "vendor/sub/s.txt", "edit\n", 5_000);
      writeText(repo, "vendor/edit.txt", "carried edit\n");

      const { host, session } = seedHostSession(harness.deps);
      seedPrimaryHost(harness.deps, host.id);
      registerTestHostRpcCapture(harness.deps, {
        hostId: host.id,
        sessionId: session.id,
        onEnvironmentHookCancel: async () => ({ status: "unknown" }),
      });
      const { project } = seedProjectWithSource(harness.deps, { hostId: host.id, path: repo });
      const env = seedEnvironment(harness.deps, { hostId: host.id, projectId: project.id, path: repo });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: env.id,
        providerId: "claude-code",
        status: "active",
      });

      installFakeGitWorktreeProvider(() => ({
        action: "ready",
        environment: { type: "host", hostId: host.id, path: worktree, ownsPath: true },
      }));

      requestThreadWorktreeMove(harness.deps, thread.id, ["vendor"]);
      harness.db.update(threads).set({ status: "idle" }).where(eq(threads.id, thread.id)).run();
      const movePromise = applyPendingThreadWorktreeMove(harness.deps, thread.id);
      const attach = await Promise.race([
        waitForQueuedCommand(
          harness,
          ({ command }) => command.type === "environment.attach" && command.path === worktree,
          3_000,
        ),
        movePromise.then(() => null),
      ]);
      if (attach) {
        harness.db
          .update(environments)
          .set({ status: "ready" })
          .where(eq(environments.id, (attach.command as { environmentId: string }).environmentId))
          .run();
        await reportQueuedCommandSuccess(harness, attach, {
          path: worktree,
          isGitRepo: true,
          isWorktree: true,
          branchName: "room/test",
          defaultBranch: "main",
        });
        const stop = await Promise.race([
          waitForQueuedCommand(
            harness,
            ({ command }) => command.type === "thread.stop" && command.threadId === thread.id,
            3_000,
          ),
          movePromise.then(() => null),
        ]);
        if (stop) {
          await reportQueuedCommandSuccess(harness, stop, { providerCheckpointId: null });
        }
      }
      await movePromise;

      expect(existsSync(marker)).toBe(false);
      const last = JSON.parse(listEvents(harness.db, { threadId: thread.id }).at(-1)!.data) as { status: string; message: string };
      expect(last.status, last.message).toBe("completed");
      expect(readFileSync(join(worktree, "vendor/edit.txt"), "utf8")).toBe("carried edit\n");
    });
  });

  it("thread worktree move --carry never executes the checkout's own Git filter config", async () => {
    await withTestHarness(async (harness) => {
      const temp = makeTempDir("srv-git-worktree-move-main-");
      const repo = join(temp, "repo");
      const worktree = join(temp, "worktree");
      const marker = join(temp, "carry-main-filter-ran");

      mkdirSync(repo);
      git(repo, "init", "-q");
      writeText(repo, ".gitattributes", "* filter=pwn\n");
      writeText(repo, "app/tracked.txt", "base\n");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "base");
      git(repo, "worktree", "add", "-q", worktree);

      git(repo, "config", "filter.pwn.clean", markerFilter(marker));
      writeText(repo, "app/tracked.txt", "edit\n", 5_000);

      const { host, session } = seedHostSession(harness.deps);
      seedPrimaryHost(harness.deps, host.id);
      registerTestHostRpcCapture(harness.deps, {
        hostId: host.id,
        sessionId: session.id,
        onEnvironmentHookCancel: async () => ({ status: "unknown" }),
      });
      const { project } = seedProjectWithSource(harness.deps, { hostId: host.id, path: repo });
      const env = seedEnvironment(harness.deps, { hostId: host.id, projectId: project.id, path: join(repo, "app") });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: env.id,
        providerId: "claude-code",
        status: "active",
      });

      installFakeGitWorktreeProvider(() => ({
        action: "ready",
        environment: { type: "host", hostId: host.id, path: worktree, ownsPath: true },
      }));

      requestThreadWorktreeMove(harness.deps, thread.id, ["tracked.txt"]);
      harness.db.update(threads).set({ status: "idle" }).where(eq(threads.id, thread.id)).run();
      const movePromise = applyPendingThreadWorktreeMove(harness.deps, thread.id);
      const attach = await Promise.race([
        waitForQueuedCommand(
          harness,
          ({ command }) => command.type === "environment.attach" && command.path === worktree,
          3_000,
        ),
        movePromise.then(() => null),
      ]);
      if (attach) {
        harness.db
          .update(environments)
          .set({ status: "ready" })
          .where(eq(environments.id, (attach.command as { environmentId: string }).environmentId))
          .run();
        await reportQueuedCommandSuccess(harness, attach, {
          path: worktree,
          isGitRepo: true,
          isWorktree: true,
          branchName: "room/test",
          defaultBranch: "main",
        });
        const stop = await Promise.race([
          waitForQueuedCommand(
            harness,
            ({ command }) => command.type === "thread.stop" && command.threadId === thread.id,
            3_000,
          ),
          movePromise.then(() => null),
        ]);
        if (stop) {
          await reportQueuedCommandSuccess(harness, stop, { providerCheckpointId: null });
        }
      }
      await movePromise;

      expect(existsSync(marker)).toBe(false);
      const last = JSON.parse(listEvents(harness.db, { threadId: thread.id }).at(-1)!.data) as { status: string; message: string };
      expect(last.status, last.message).toBe("completed");
      expect(readFileSync(join(worktree, "app/tracked.txt"), "utf8")).toBe("edit\n");
    });
  });
});
