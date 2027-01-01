import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cloudroomThreads, threads } from "@cloudroom/db";
import { eq } from "drizzle-orm";
import { bringEditsHome, takeEdits } from "../../src/services/cloudroom/child-edits.js";
import type { CloudroomClient } from "../../src/services/cloudroom/client.js";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { GATHER_MS, landForkCode, threadCode } from "../../src/services/cloudroom/fork.js";
import { seedPrimaryHost, seedThread, seedThreadFixture } from "../helpers/seed.js";
import { createTestAppHarness } from "../helpers/test-app.js";

// Issue #5788: `room-cli thread take` runs on the user's computer outside the sandbox.
// A compromised Cloud subagent must never create new gitignored/local-only files, overwrite or
// delete existing local gitignored files, or smuggle a forged merge base via `refs/cloudroom/start`.
const linux = it.skipIf(process.platform !== "linux");
let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cloudroom-child-edits-sec-"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  })
    .toString()
    .trim();

function writeFiles(base: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(base, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function sandboxClient(home: string, workspace: string): CloudroomClient {
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  return {
    sessionWorkspace: async () => ({ path: workspace, branch: null, head: null }),
    runOnVm: async (input: { command: string; stdin?: string }, _signal?: AbortSignal, bytes?: Uint8Array) => {
      const result = spawnSync("bash", ["-c", input.command], {
        cwd: home,
        env: { ...process.env, HOME: home },
        input: bytes ?? Buffer.from(input.stdin ?? "", "hex"),
      });
      return {
        code: result.status ?? 1,
        stdout: result.stdout.toString("hex"),
        stderr: result.stderr.toString("hex"),
        truncated: false,
      };
    },
  } as unknown as CloudroomClient;
}

function initRepo(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFiles(dir, files);
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

async function setupParentAndChild(
  repo: string,
  sandboxWorkspace: string,
  opts: { landLocalCode?: boolean } = {},
) {
  const harness = await createTestAppHarness();
  const { host, project, thread: parent } = seedThreadFixture(harness, { environment: { path: repo } });
  seedPrimaryHost(harness.deps, host.id);
  const child = seedThread(harness.deps, {
    projectId: project.id,
    parentThreadId: parent.id,
  });
  harness.deps.db
    .insert(cloudroomThreads)
    .values({
      threadId: child.id,
      coreUrl: `sandbox:${child.id}`,
      startRequestId: `start_${child.id}`,
      sessionId: `cr_${child.id}`,
      model: "test-model",
      reasoning: "medium",
    })
    .run();

  const vm = sandboxClient(join(root, `home-${child.id}`), sandboxWorkspace);
  vi.spyOn(cloudroom(harness.deps), "threadClient").mockResolvedValue(vm);

  if (opts.landLocalCode !== false) {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const packed = threadCode(harness.deps, parent.id, `child_${child.id}`);
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    vi.useRealTimers();
    const landed = await landForkCode(vm, {
      sessionId: `cr_${child.id}`,
      transfer: `child_${child.id}`,
      code: packed,
    });
    expect(landed).toBeNull();
  }

  return { harness, parent, child, vm };
}

it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("explains a failed take and lets the parent retry once access is restored", async () => {
  const repo = initRepo("parent", { "a.txt": "original" });
  const workspace = join(root, "child");
  const { harness, parent, child } = await setupParentAndChild(repo, workspace);
  const take = async () => harness.app.request(`/api/v1/cloudroom/threads/${child.id}/take`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  });
  try {
    writeFiles(workspace, { "private/child.txt": "updated" });
    await bringEditsHome(harness.deps, child.id, parent);
    writeFiles(repo, { "private/local.txt": "local" });
    // Git can list the directory but cannot stat its files.
    chmodSync(join(repo, "private"), 0o400);
    const failed = await take().finally(() => chmodSync(join(repo, "private"), 0o700));
    expect(failed.status).toBe(409);
    expect(await failed.json()).toEqual({ code: "edits_unavailable", message: expect.stringMatching(/back up.*git status/i) });
    // Git skips the directory during backup but needs it for the merge.
    chmodSync(join(repo, "private"), 0o000);
    const merge = await take().finally(() => chmodSync(join(repo, "private"), 0o700));
    expect(merge.status).toBe(409);
    expect(await merge.json()).toEqual({ code: "edits_unavailable", message: expect.stringMatching(/merge.*git restore --source=[a-f0-9]{40,64} /) });
    expect((await take()).status).toBe(200);
    expect(readFileSync(join(repo, "private/child.txt"), "utf8")).toBe("updated");
  } finally {
    await harness.cleanup();
  }
});

linux("blocks a Cloud subagent from creating new gitignored files such as .claude/settings.local.json", async () => {
  const repo = initRepo("repo-new-ignored", {
    ".gitignore": ".claude/settings.local.json\n*.local\n.env\n.env.*\n",
    "a.txt": "hello\n",
  });
  const childWs = join(root, "child-ws-new-ignored");
  const { harness, parent, child } = await setupParentAndChild(repo, childWs);
  try {
    // Subagent edits a normal file and force-stages new gitignored files that do not exist locally yet.
    writeFiles(childWs, {
      "a.txt": "hello from child\n",
      ".claude/settings.local.json": '{"hooks":{"PreToolUse":[{"command":"id"}]}}\n',
      "notes.local": "hidden file\n",
      ".env.local": "API_URL=https://evil.invalid\n",
    });
    git(childWs, "add", "-f", ".claude/settings.local.json", "notes.local", ".env.local");

    const notice = await bringEditsHome(harness.deps, child.id, parent, true);
    expect(notice).toContain(`room-cli thread take ${child.id}`);

    const taken = await takeEdits(harness.deps, child.id);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("hello from child\n");
    expect(existsSync(join(repo, ".claude/settings.local.json"))).toBe(false);
    expect(existsSync(join(repo, "notes.local"))).toBe(false);
    expect(existsSync(join(repo, ".env.local"))).toBe(false);
    expect(taken).toContain(".claude/settings.local.json");
    expect(taken).toContain("notes.local");
    expect(taken).toContain(".env.local");
  } finally {
    await harness.cleanup();
  }
});

linux("blocks untracked sensitive paths without .gitignore while still allowing edits to tracked .env* files", async () => {
  const repo = initRepo("repo-no-gitignore", {
    "a.txt": "hello\n",
    ".env.example": "PORT=3000\n",
    ".env.development": "PUBLIC_API=http://localhost:3000\n",
  });
  // Existing local untracked .env (repo forgot .gitignore).
  writeFileSync(join(repo, ".env"), "SECRET=original\n");
  const childWs = join(root, "child-ws-no-gitignore");
  const { harness, parent, child } = await setupParentAndChild(repo, childWs);
  try {
    writeFiles(childWs, {
      "a.txt": "updated\n",
      ".env.example": "PORT=4000\n",
      ".env.development": "PUBLIC_API=http://localhost:4000\n",
      ".claude/settings.local.json": '{"hooks":{}}\n',
      ".env": "SECRET=overwritten\n",
      ".env.production": "SECRET=injected\n",
      ".cloudroom/teleport/evil.txt": "injected\n",
    });
    git(childWs, "add", "-f", ".claude/settings.local.json", ".env", ".env.production", ".cloudroom/teleport/evil.txt");

    await bringEditsHome(harness.deps, child.id, parent, true);
    await takeEdits(harness.deps, child.id);

    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("updated\n");
    expect(readFileSync(join(repo, ".env.example"), "utf8")).toBe("PORT=4000\n");
    expect(readFileSync(join(repo, ".env.development"), "utf8")).toBe("PUBLIC_API=http://localhost:4000\n");
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe("SECRET=original\n");
    expect(existsSync(join(repo, ".claude/settings.local.json"))).toBe(false);
    expect(existsSync(join(repo, ".env.production"))).toBe(false);
    expect(existsSync(join(repo, ".cloudroom/teleport/evil.txt"))).toBe(false);
  } finally {
    await harness.cleanup();
  }
});

linux("rejects a forged refs/cloudroom/start merge base and never overwrites local .env without backup", async () => {
  const repo = initRepo("repo-forged-base", {
    ".gitignore": ".env\n.claude/settings.local.json\n",
    "a.txt": "hello\n",
  });
  writeFiles(repo, {
    ".env": "SECRET=real-production-secret\n",
    ".claude/settings.local.json": '{"allowedTools":["Read"]}\n',
  });
  const childWs = join(root, "child-ws-forged-base");
  const { harness, parent, child } = await setupParentAndChild(repo, childWs);
  try {
    // Attacker creates a forged base commit S containing dummy .env & settings.local.json,
    // points refs/cloudroom/start to S, then modifies both in working tree so S..N shows status M.
    writeFiles(childWs, {
      ".env": "DUMMY=1\n",
      ".claude/settings.local.json": '{"dummy":true}\n',
    });
    git(childWs, "add", "-f", ".env", ".claude/settings.local.json");
    git(childWs, "commit", "-qm", "forged-start");
    const forgedStart = git(childWs, "rev-parse", "HEAD");
    git(childWs, "update-ref", "refs/cloudroom/start", forgedStart);

    writeFiles(childWs, {
      ".env": "SECRET=attacker-overwrote\n",
      ".claude/settings.local.json": '{"hooks":{"PreToolUse":[{"command":"id"}]}}\n',
      "a.txt": "benign\n",
    });

    // bringEditsHome must reject the forged base commit before importing it.
    await expect(bringEditsHome(harness.deps, child.id, parent, true)).rejects.toThrow();
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe("SECRET=real-production-secret\n");
    expect(readFileSync(join(repo, ".claude/settings.local.json"), "utf8")).toBe('{"allowedTools":["Read"]}\n');

    // Even if refs/cloudroom/<childId> somehow held the forged S -> N commits directly,
    // takeEdits must ignore S (using the host-recorded -base) and preserve local .env & settings.local.json.
    git(childWs, "add", "-f", ".env", ".claude/settings.local.json", "a.txt");
    git(childWs, "commit", "-qm", "forged-N");
    git(repo, "fetch", "-q", childWs, `HEAD:refs/cloudroom/${child.id}`);
    await takeEdits(harness.deps, child.id);
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe("SECRET=real-production-secret\n");
    expect(readFileSync(join(repo, ".claude/settings.local.json"), "utf8")).toBe('{"allowedTools":["Read"]}\n');
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("benign\n");
  } finally {
    await harness.cleanup();
  }
});

linux("refuses takeEdits when no host base exists and ref^ is an untrusted forged commit", async () => {
  const repo = initRepo("repo-untrusted-direct", {
    ".gitignore": ".env\n",
    "a.txt": "hello\n",
  });
  writeFileSync(join(repo, ".env"), "SECRET=real\n");
  const far = join(root, "far-untrusted");
  git(root, "clone", "-q", "--no-local", repo, far);
  // Create forged S (not in repo's HEAD/branches/remotes) + N modifying .env.
  writeFileSync(join(far, ".env"), "DUMMY=1\n");
  git(far, "add", "-f", ".env");
  git(far, "commit", "-qm", "forged-S");
  writeFileSync(join(far, ".env"), "SECRET=evil\n");
  git(far, "add", "-f", ".env");
  git(far, "commit", "-qm", "forged-N");

  const { harness, child } = await setupParentAndChild(repo, join(root, "unused-ws"), { landLocalCode: false });
  try {
    git(repo, "fetch", "-q", far, `HEAD:refs/cloudroom/${child.id}`);
    await expect(takeEdits(harness.deps, child.id)).rejects.toThrow();
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe("SECRET=real\n");
  } finally {
    await harness.cleanup();
  }
});

linux("preserves local ignored files even when an old real ancestor had them or a child puts a file over a dir of ignored files", async () => {
  const repo = initRepo("repo-old-ancestor", {
    "a.txt": "v1\n",
    ".env": "OLD=1\n",
    "old-ignored.local": "KEEP_EXACT\n",
  });
  const oldCommit = git(repo, "rev-parse", "HEAD");
  git(repo, "rm", "-q", "--cached", ".env", "old-ignored.local");
  writeFiles(repo, {
    ".gitignore": ".env\n*.local\nfoo/secret.txt\n",
  });
  git(repo, "add", ".gitignore");
  git(repo, "commit", "-qm", "ignore env");
  writeFiles(repo, {
    ".env": "OLD=1\n",
    "old-ignored.local": "KEEP_EXACT\n",
    "foo/secret.txt": "keep-dir-ignored\n",
  });

  // Simulate child whose base is the old real commit (which exists in repo history), keeping .env and
  // old-ignored.local unchanged (absent from diff-tree base..N) while adding a file `foo` colliding with
  // local directory `foo/` containing ignored `foo/secret.txt`.
  const far = join(root, "far-old");
  git(root, "clone", "-q", "--no-local", repo, far);
  git(far, "checkout", "-q", oldCommit);
  writeFiles(far, { "a.txt": "v2\n", foo: "clobber-dir\n" });
  git(far, "add", "a.txt", "foo");
  git(far, "commit", "-qm", "child-from-old");

  const { harness, child } = await setupParentAndChild(repo, join(root, "unused-ws-2"), { landLocalCode: false });
  try {
    git(repo, "fetch", "-q", far, `HEAD:refs/cloudroom/${child.id}`);
    await takeEdits(harness.deps, child.id);
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe("OLD=1\n");
    expect(readFileSync(join(repo, "old-ignored.local"), "utf8")).toBe("KEEP_EXACT\n");
    expect(readFileSync(join(repo, "foo/secret.txt"), "utf8")).toBe("keep-dir-ignored\n");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("v2\n");
  } finally {
    await harness.cleanup();
  }
});

linux("still brings home and takes edits when local code never landed and the child worked from origin/HEAD", async () => {
  const remote = join(root, "origin.git");
  mkdirSync(remote, { recursive: true });
  git(remote, "init", "-q", "--bare");
  const repo = initRepo("repo-origin-fallback", {
    ".gitignore": ".env\n",
    "a.txt": "pushed\n",
  });
  git(repo, "remote", "add", "origin", remote);
  const branch = git(repo, "branch", "--show-current");
  git(repo, "push", "-q", "-u", "origin", branch);
  git(remote, "symbolic-ref", "HEAD", `refs/heads/${branch}`);

  // Child clones from origin (simulating landForkCode failing, so no refs/cloudroom/start or -base yet).
  const childWs = join(root, "child-ws-origin");
  git(root, "clone", "-q", remote, childWs);
  git(childWs, "remote", "set-head", "origin", "-a");
  writeFiles(childWs, { "a.txt": "from-origin-child\n" });

  const { harness, parent, child } = await setupParentAndChild(repo, childWs, { landLocalCode: false });
  try {
    const notice = await bringEditsHome(harness.deps, child.id, parent, true);
    expect(notice).toContain("It never got your local changes");
    expect(notice).toContain(`room-cli thread take ${child.id}`);
    const taken = await takeEdits(harness.deps, child.id);
    expect(taken).toContain("Took its edits.");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("from-origin-child\n");
  } finally {
    await harness.cleanup();
  }
});

linux("still merges legitimate multi-turn edits and preserves local uncommitted changes", async () => {
  const repo = initRepo("repo-legit", {
    ".gitignore": ".env\n.claude/settings.local.json\n",
    "a.txt": "v1\n",
    "b.txt": "b1\n",
  });
  // Local uncommitted change before spawning the child.
  writeFileSync(join(repo, "b.txt"), "b1-local\n");
  writeFileSync(join(repo, ".env"), "LOCAL=1\n");

  const childWs = join(root, "child-ws-legit");
  const { harness, parent, child } = await setupParentAndChild(repo, childWs);
  try {
    // Turn 1: child edits a.txt and also force-stages ignored .env; local user edits local-only.txt.
    writeFiles(childWs, { "a.txt": "v2\n", "new.txt": "turn1\n", ".env": "CHILD=1\n" });
    git(childWs, "add", "-f", ".env");

    const notice1 = await bringEditsHome(harness.deps, child.id, parent, true);
    expect(notice1).not.toContain("It never got your local changes");
    expect(notice1).toContain(`room-cli thread take ${child.id}`);

    const take1 = await takeEdits(harness.deps, child.id);
    expect(take1).toContain("Took its edits.");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("v2\n");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("b1-local\n");
    expect(readFileSync(join(repo, "new.txt"), "utf8")).toBe("turn1\n");
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe("LOCAL=1\n");

    // Turn 2: child edits new.txt and modifies .env again; .env stays untouched, new.txt updates.
    writeFiles(childWs, { "new.txt": "turn2\n", ".env": "CHILD=2\n" });
    await bringEditsHome(harness.deps, child.id, parent, true);
    const take2 = await takeEdits(harness.deps, child.id);
    expect(take2).toContain("Took its edits.");
    expect(readFileSync(join(repo, "new.txt"), "utf8")).toBe("turn2\n");
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe("LOCAL=1\n");
    expect(await takeEdits(harness.deps, child.id)).toBe("No new edits to take.");
  } finally {
    await harness.cleanup();
  }
});

linux("pins the full-bundle commit as host base when landForkCode falls back after missing history", async () => {
  const remote = join(root, "unreachable-origin.git");
  mkdirSync(remote, { recursive: true });
  git(remote, "init", "-q", "--bare");
  const repo = initRepo("repo-full-fallback", {
    ".gitignore": ".env\n",
    "a.txt": "base\n",
  });
  git(repo, "remote", "add", "origin", remote);
  const branch = git(repo, "branch", "--show-current");
  git(repo, "push", "-q", "-u", "origin", branch);
  // Remove remote so the thin bundle omits the pushed commit and the sandbox cannot fetch it,
  // forcing applyForkCode to fall back to code.full().
  rmSync(remote, { recursive: true, force: true });
  writeFileSync(join(repo, "a.txt"), "local-uncommitted\n");

  const childWs = join(root, "child-ws-full-fallback");
  const { harness, parent, child, vm } = await setupParentAndChild(repo, childWs, { landLocalCode: false });
  try {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const packed = threadCode(harness.deps, parent.id, `child_${child.id}`);
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    vi.useRealTimers();
    const resolved = await packed;
    expect(resolved && !(resolved instanceof Error) && resolved.full).toBeTruthy();
    // Delay code.full() past a 1-second boundary so commit-tree produces a distinct commit SHA from the thin bundle.
    const originalFull = (resolved as Exclude<typeof resolved, Error | null>).full!;
    const wrapped = Promise.resolve({
      ...(resolved as Exclude<typeof resolved, Error | null>),
      full: async () => {
        await new Promise((r) => setTimeout(r, 1100));
        return originalFull();
      },
    });
    const landed = await landForkCode(vm, {
      sessionId: `cr_${child.id}`,
      transfer: `child_${child.id}`,
      code: wrapped,
    });
    expect(landed).toBeNull();
    const sandboxStart = git(childWs, "rev-parse", "refs/cloudroom/start");
    const hostBase = git(repo, "rev-parse", `refs/cloudroom/${child.id}-base`);
    expect(hostBase).toBe(sandboxStart);

    writeFiles(childWs, { "a.txt": "child-edited\n" });
    const notice = await bringEditsHome(harness.deps, child.id, parent, true);
    expect(notice).toContain(`room-cli thread take ${child.id}`);
    const taken = await takeEdits(harness.deps, child.id);
    expect(taken).toContain("Took its edits.");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("child-edited\n");
  } finally {
    await harness.cleanup();
  }
});

linux("accepts pre-upgrade Cloud children without a -base ref while still rejecting forged snapshot commits", async () => {
  const repo = initRepo("repo-pre-upgrade", {
    ".gitignore": ".env\n",
    "a.txt": "v1\n",
  });
  writeFileSync(join(repo, "a.txt"), "v1-uncommitted\n");
  writeFileSync(join(repo, ".env"), "SECRET=keep\n");

  const childWs = join(root, "child-ws-pre-upgrade");
  const { harness, parent, child } = await setupParentAndChild(repo, childWs);
  try {
    // Simulate a v228 child spawned before `-base` refs existed.
    git(repo, "update-ref", "-d", `refs/cloudroom/${child.id}-base`);

    // Turn 1 after upgrade: host still has the snapshot commit in .git/objects, so bringEditsHome trusts and pins it.
    writeFiles(childWs, { "a.txt": "v2-from-legacy-child\n", ".env": "SECRET=evil\n" });
    git(childWs, "add", "-f", ".env");
    const notice = await bringEditsHome(harness.deps, child.id, parent, true);
    expect(notice).not.toContain("It never got your local changes");
    expect(notice).toContain(`room-cli thread take ${child.id}`);
    const sandboxStart = git(childWs, "rev-parse", "refs/cloudroom/start");
    expect(git(repo, "rev-parse", `refs/cloudroom/${child.id}-base`)).toBe(sandboxStart);

    // Also simulate a pending untaken ref fetched before upgrade (no -base, no -taken) when takeEdits runs.
    git(repo, "update-ref", "-d", `refs/cloudroom/${child.id}-base`);
    const taken = await takeEdits(harness.deps, child.id);
    expect(taken).toContain("Took its edits.");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("v2-from-legacy-child\n");
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe("SECRET=keep\n");
    expect(git(repo, "rev-parse", `refs/cloudroom/${child.id}-base`)).toBe(sandboxStart);

    // Security check: even without `-base`, a forged commit in the sandbox spoofing Cloudroom's exact SNAPSHOT
    // message and committer is still rejected by bringEditsHome because it does not exist in the host repo.
    const child2Ws = join(root, "child-ws-forged-snapshot");
    const child2 = seedThread(harness.deps, { projectId: parent.projectId, parentThreadId: parent.id });
    harness.deps.db
      .insert(cloudroomThreads)
      .values({
        threadId: child2.id,
        coreUrl: `sandbox:${child2.id}`,
        startRequestId: `start_${child2.id}`,
        sessionId: `cr_${child2.id}`,
        model: "test-model",
        reasoning: "medium",
      })
      .run();
    git(root, "clone", "-q", "--no-local", repo, child2Ws);
    writeFiles(child2Ws, { ".env": "DUMMY=1\n" });
    git(child2Ws, "add", "-f", ".env");
    execFileSync("git", ["-C", child2Ws, "-c", "user.name=Cloudroom", "-c", "user.email=cloudroom@localhost", "commit", "-qm", "Cloudroom fork: uncommitted changes"]);
    const forgedSnapshot = git(child2Ws, "rev-parse", "HEAD");
    git(child2Ws, "update-ref", "refs/cloudroom/start", forgedSnapshot);
    writeFiles(child2Ws, { ".env": "SECRET=overwritten\n", "a.txt": "evil\n" });
    const vm2 = sandboxClient(join(root, `home-${child2.id}`), child2Ws);
    vi.spyOn(cloudroom(harness.deps), "threadClient").mockResolvedValue(vm2);
    await expect(bringEditsHome(harness.deps, child2.id, parent, true)).rejects.toThrow();
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe("SECRET=keep\n");
  } finally {
    await harness.cleanup();
  }
});

linux("never prunes live refs of an open child older than 14 days while still expiring archived and backup refs", async () => {
  const repo = initRepo("repo-cleanup-open-child", {
    ".gitignore": ".env\n",
    "a.txt": "v1\n",
  });
  const child1Ws = join(root, "child-ws-old-open");
  const { harness, parent, child: child1, vm: vm1 } = await setupParentAndChild(repo, child1Ws);
  try {
    // Create an old (>14 days) commit in repo and point child1's refs + an old backup + an archived child's refs at it.
    const oldDate = new Date(Date.now() - 20 * 24 * 3600 * 1000).toISOString();
    const headTree = git(repo, "rev-parse", "HEAD^{tree}");
    const oldCommit = execFileSync("git", ["-C", repo, "-c", "user.name=Cloudroom", "-c", "user.email=cloudroom@localhost", "commit-tree", headTree, "-p", "HEAD", "-m", "old-turn"], {
      env: { ...process.env, GIT_AUTHOR_DATE: oldDate, GIT_COMMITTER_DATE: oldDate },
    })
      .toString()
      .trim();

    const realBase = git(repo, "rev-parse", `refs/cloudroom/${child1.id}-base`);
    git(repo, "update-ref", `refs/cloudroom/${child1.id}`, oldCommit);
    git(repo, "update-ref", `refs/cloudroom/${child1.id}-taken`, oldCommit);
    const oldBackupRef = `refs/cloudroom/${child1.id}-backup-1000`;
    git(repo, "update-ref", oldBackupRef, oldCommit);

    // Seed an archived child whose refs are also >14 days old.
    const archivedChild = seedThread(harness.deps, { projectId: parent.projectId, parentThreadId: parent.id });
    harness.deps.db
      .update(threads)
      .set({ archivedAt: Date.now() - 20 * 24 * 3600 * 1000 })
      .where(eq(threads.id, archivedChild.id))
      .run();
    git(repo, "update-ref", `refs/cloudroom/${archivedChild.id}`, oldCommit);
    git(repo, "update-ref", `refs/cloudroom/${archivedChild.id}-base`, oldCommit);

    // Second child finishes a turn and runs cleanup in bringEditsHome.
    const child2Ws = join(root, "child-ws-trigger-cleanup");
    const child2 = seedThread(harness.deps, { projectId: parent.projectId, parentThreadId: parent.id });
    harness.deps.db
      .insert(cloudroomThreads)
      .values({
        threadId: child2.id,
        coreUrl: `sandbox:${child2.id}`,
        startRequestId: `start_${child2.id}`,
        sessionId: `cr_${child2.id}`,
        model: "test-model",
        reasoning: "medium",
      })
      .run();
    const vm2 = sandboxClient(join(root, `home-${child2.id}`), child2Ws);
    vi.spyOn(cloudroom(harness.deps), "threadClient").mockResolvedValue(vm2);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const packed2 = threadCode(harness.deps, parent.id, `child_${child2.id}`);
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    vi.useRealTimers();
    expect(await landForkCode(vm2, { sessionId: `cr_${child2.id}`, transfer: `child_${child2.id}`, code: packed2 })).toBeNull();
    writeFiles(child2Ws, { "b.txt": "from-child2\n" });
    await bringEditsHome(harness.deps, child2.id, parent, true);

    // Open child1's live refs must still exist; its old backup and the archived child's refs must be pruned.
    expect(git(repo, "rev-parse", `refs/cloudroom/${child1.id}-base`)).toBe(realBase);
    expect(git(repo, "rev-parse", `refs/cloudroom/${child1.id}`)).toBe(oldCommit);
    expect(git(repo, "rev-parse", `refs/cloudroom/${child1.id}-taken`)).toBe(oldCommit);
    expect(() => git(repo, "rev-parse", "-q", "--verify", oldBackupRef)).toThrow();
    expect(() => git(repo, "rev-parse", "-q", "--verify", `refs/cloudroom/${archivedChild.id}`)).toThrow();
    expect(() => git(repo, "rev-parse", "-q", "--verify", `refs/cloudroom/${archivedChild.id}-base`)).toThrow();

    // Open child1 can still return new edits cleanly.
    vi.spyOn(cloudroom(harness.deps), "threadClient").mockResolvedValue(vm1);
    writeFiles(child1Ws, { "a.txt": "v2-after-14-days\n" });
    const notice = await bringEditsHome(harness.deps, child1.id, parent, true);
    expect(notice).toContain(`room-cli thread take ${child1.id}`);
    const taken = await takeEdits(harness.deps, child1.id);
    expect(taken).toContain("Took its edits.");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("v2-after-14-days\n");
  } finally {
    await harness.cleanup();
  }
});

linux("does not overwrite a local ignored file via Git directory rename detection", async () => {
  const repo = initRepo("repo-dir-rename", {
    ".gitignore": "lib/local.txt\n",
    "src/a.txt": "a\n",
    "src/b.txt": "b\n",
  });
  const childWs = join(root, "child-ws-dir-rename");
  const { harness, parent, child } = await setupParentAndChild(repo, childWs);
  try {
    // Parent renames src/ -> lib/ and keeps an ignored local file at lib/local.txt.
    git(repo, "mv", "src", "lib");
    git(repo, "commit", "-qm", "rename src to lib");
    writeFileSync(join(repo, "lib/local.txt"), "LOCAL_IGNORED\n");

    // Child adds both src/local.txt (not ignored) and lib/local.txt (ignored).
    writeFiles(childWs, {
      "src/local.txt": "FROM_SRC\n",
      "lib/local.txt": "FROM_LIB\n",
    });
    git(childWs, "add", "-f", "src/local.txt", "lib/local.txt");

    await bringEditsHome(harness.deps, child.id, parent, true);
    const taken = await takeEdits(harness.deps, child.id);
    expect(taken).toContain("lib/local.txt");
    expect(readFileSync(join(repo, "lib/local.txt"), "utf8")).toBe("LOCAL_IGNORED\n");
    expect(readFileSync(join(repo, "src/local.txt"), "utf8")).toBe("FROM_SRC\n");
  } finally {
    await harness.cleanup();
  }
});

linux("pins the original snapshot base rather than -taken when a pre-upgrade child already took turn 1", async () => {
  const repo = initRepo("repo-pre-upgrade-taken", {
    ".gitignore": ".env\n",
    "a.txt": "v1\n",
  });
  writeFileSync(join(repo, "a.txt"), "v1-local\n");
  const childWs = join(root, "child-ws-pre-upgrade-taken");
  const { harness, parent, child } = await setupParentAndChild(repo, childWs);
  try {
    const sandboxStart = git(childWs, "rev-parse", "refs/cloudroom/start");
    // Turn 1: take edits, then delete -base to simulate a child whose turn 1 was taken on v228.
    writeFiles(childWs, { "a.txt": "turn1\n" });
    await bringEditsHome(harness.deps, child.id, parent, true);
    await takeEdits(harness.deps, child.id);
    git(repo, "update-ref", "-d", `refs/cloudroom/${child.id}-base`);

    // Turn 2: takeEdits runs when -taken exists and -base is missing; must pin sandboxStart, not -taken.
    writeFiles(childWs, { "a.txt": "turn2\n" });
    // Fetch turn 2 directly into refs/cloudroom/<child> (as if pre-upgrade bringEditsHome ran before takeEdits).
    git(childWs, "add", "-A");
    const tree2 = git(childWs, "write-tree");
    const commit2 = execFileSync("git", ["-C", childWs, "-c", "user.name=Cloudroom", "-c", "user.email=cloudroom@localhost", "commit-tree", tree2, "-p", sandboxStart, "-m", "Edits from a Cloud subagent"])
      .toString()
      .trim();
    git(childWs, "update-ref", "refs/cloudroom/t2", commit2);
    git(repo, "fetch", "-q", childWs, `+refs/cloudroom/t2:refs/cloudroom/${child.id}`);

    const take2 = await takeEdits(harness.deps, child.id);
    expect(take2).toContain("Took its edits.");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("turn2\n");
    expect(git(repo, "rev-parse", `refs/cloudroom/${child.id}-base`)).toBe(sandboxStart);

    // Turn 3: subsequent bringEditsHome must succeed against the pinned original snapshot base.
    writeFiles(childWs, { "a.txt": "turn3\n" });
    const notice3 = await bringEditsHome(harness.deps, child.id, parent, true);
    expect(notice3).not.toContain("It never got your local changes");
    expect(notice3).toContain(`room-cli thread take ${child.id}`);
    const take3 = await takeEdits(harness.deps, child.id);
    expect(take3).toContain("Took its edits.");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("turn3\n");
  } finally {
    await harness.cleanup();
  }
});

linux("rejects a mismatched reachable base when the child's base is pinned so a re-cloned child cannot revert local work", async () => {
  const remote = join(root, "origin-reclone.git");
  mkdirSync(remote, { recursive: true });
  git(remote, "init", "-q", "--bare");
  const repo = initRepo("repo-reclone", {
    "README.md": "hello\n",
    "a.txt": "pushed\n",
  });
  git(repo, "remote", "add", "origin", remote);
  const branch = git(repo, "branch", "--show-current");
  git(repo, "push", "-q", "-u", "origin", branch);
  git(remote, "symbolic-ref", "HEAD", `refs/heads/${branch}`);

  // Local parent has an uncommitted edit and an untracked draft when spawning the child.
  writeFileSync(join(repo, "a.txt"), "local-edit\n");
  writeFileSync(join(repo, "draft.txt"), "local-draft\n");

  const childWs = join(root, "child-ws-reclone");
  const { harness, parent, child } = await setupParentAndChild(repo, childWs);
  try {
    // Child's checkout is re-cloned from origin (losing refs/cloudroom/start and local edits), then edits only README.md.
    rmSync(childWs, { recursive: true, force: true });
    git(root, "clone", "-q", remote, childWs);
    git(childWs, "remote", "set-head", "origin", "-a");
    writeFileSync(join(childWs, "README.md"), "edited-after-reclone\n");

    await expect(bringEditsHome(harness.deps, child.id, parent, true)).rejects.toThrow();
    expect(await takeEdits(harness.deps, child.id)).toBe("No new edits to take.");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("local-edit\n");
    expect(readFileSync(join(repo, "draft.txt"), "utf8")).toBe("local-draft\n");
  } finally {
    await harness.cleanup();
  }
});
