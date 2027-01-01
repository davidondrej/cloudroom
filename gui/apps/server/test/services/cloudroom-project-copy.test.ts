import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import type { CloudroomClient } from "../../src/services/cloudroom/client.js";
import { cloudroomCommands, cloudroomThreads, createThread, getProject, replaceProjectGitRemoteUrl, setProjectGithubRepo } from "@cloudroom/db";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { copyProject, envRefusal, githubRepository, gitSaid, ignoredHookScripts, localFiles, localProjectNote, movedRepos, pack, planNewProjectCopy, planProjectCopyOrThrow, packSkills, projectRemote, refreshProjectRemote, repoPlace, skillFiles } from "../../src/services/cloudroom/project-copy.js";
import { parseGhHostsLogin } from "../../src/services/cloudroom/sandboxes.js";
import { redactSecrets } from "../../src/services/cloudroom/shares.js";
import { projectCopyProgress, saveProjectCopyProgress } from "../../src/services/cloudroom/store.js";
import { seedHostSession, seedPrimaryHost, seedProjectWithSource } from "../helpers/seed.js";
import { createTestAppHarness } from "../helpers/test-app.js";

it("gives a GitHub repo's Cloud clone and loops one URL, whatever the remote's form, without credentials", () => {
  // The Loops picker shows these as GitHub repos too, so their Cloud loops are not refused as "not on GitHub".
  const remotes = ["https://github.com/acme/app", "git@github.com:acme/app.git", "ssh://git@github.com/acme/app.git", "https://x-access-token:SECRET@GitHub.com/acme/app/", "http://www.github.com/acme/app"];
  expect(remotes.map(githubRepository)).toEqual(remotes.map(() => "https://github.com/acme/app"));
  expect(["https://notgithub.com/acme/app", "https://github.example.com/acme/app", "/Users/me/app", null].map(githubRepository)).toEqual([null, null, null, null]);
});

it("Teleport to Cloud copies staged, unstaged, and untracked work plus ignored .env files", async () => {
  const root = mkdtempSync(join(tmpdir(), "cloudroom-project-copy-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args]);
  const write = (text: string) => (path: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  try {
    git("init", "-q");
    writeFileSync(join(root, ".gitignore"), "node_modules\n.env\n");
    ["staged.txt", "unstaged.txt", "clean.txt", ".env.example", "env.template"].forEach(write("old"));
    git("add", ".");
    git("commit", "-qm", "init");
    ["staged.txt", "added.txt", "unstaged.txt", "untracked.txt", ".env", ".env.example", ".env.test", "apps/web/.env", ".env.ita", "node_modules/pkg/index.js"].forEach(write("new"));
    git("add", "staged.txt", "added.txt", ".env.test");
    git("mv", "env.template", ".env.local");
    git("add", "-N", ".env.ita");

    expect((await localFiles(root, "changed")).sort()).toEqual([".env", ".env.example", ".env.ita", ".env.local", ".env.test", "added.txt", "apps/web/.env", "staged.txt", "unstaged.txt", "untracked.txt"]);
    // Decision (#140): a project at a repo root keeps its ignored `.env` files at any depth, since monorepo apps need theirs.
    // A committed `.env.example` comes from the clone, so its edit stays here (#1405); staged new, renamed and intent-to-add ones are sent.
    expect((await localFiles(root, "env")).sort()).toEqual([".env", ".env.ita", ".env.local", ".env.test", "apps/web/.env"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "linux")("names the Git-ignored scripts the project's Claude Code hooks run, without copying them, even when the copy fails (#3273)", async () => {
  const harness = await createTestAppHarness();
  const root = mkdtempSync(join(tmpdir(), "cloudroom-project-copy-")), mac = join(root, "mac");
  const git = (...args: string[]) => execFileSync("git", ["-C", mac, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args]);
  try {
    mkdirSync(mac);
    git("init", "-q");
    const hooks = ['python3 "$CLAUDE_PROJECT_DIR"/.claude/hooks/guard.py', `"${mac}/tools/my check.sh" --config logs/private.json`, "python3 -u lint.pyc >> logs/hook.log", "bash scripts/ok.sh 2> logs/err.log", "deno run --allow-read logs/x.ts", "~/hooks/global.sh"];
    const settings = { hooks: { PreToolUse: [{ matcher: "Bash", hooks: hooks.map((command) => ({ type: "command", command })) }] } };
    const local = { hooks: { Stop: [{ hooks: [{ type: "command", command: "bash logs/local-only.sh" }] }] } };
    for (const [path, text] of [[".gitignore", ".claude/hooks/\ntools/\nlogs/\n*.pyc\n.claude/settings.local.json\n"], [".claude/settings.json", JSON.stringify(settings)], [".claude/settings.local.json", JSON.stringify(local)], [".claude/hooks/guard.py", "x"], ["tools/my check.sh", "x"], ["lint.pyc", "x"], ["scripts/ok.sh", "x"]]) {
      mkdirSync(dirname(join(mac, path)), { recursive: true });
      writeFileSync(join(mac, path), text);
    }
    git("add", ".");
    git("commit", "-qm", "init");
    // Only each hook's script counts, never its arguments or output files; the Git-ignored local settings never reach Cloud, so they're skipped.
    expect((await ignoredHookScripts(mac)).sort()).toEqual([".claude/hooks/guard.py", "lint.pyc", "logs/x.ts", "tools/my check.sh"]);
    expect(await localFiles(mac, "changed")).toEqual([]);

    // A resumed Teleport whose edits arrive late still names them, with its own error. The sandbox is bash here.
    writeFileSync(join(mac, "notes.txt"), "new");
    mkdirSync(join(root, "cloud/.git"), { recursive: true });
    const client = {
      workspace: async (folder: string) => ({ path: join(root, folder) }),
      alive: async () => {},
      runOnVm: async ({ command, stdin }: { command: string; stdin?: string }, _signal?: AbortSignal, bytes?: Uint8Array) => {
        const result = spawnSync("bash", ["-c", command], { cwd: root, input: bytes ?? Buffer.from(stdin ?? "", "hex") });
        return { code: result.status ?? 1, stdout: result.stdout.toString("hex"), stderr: result.stderr.toString("hex") };
      },
    } as unknown as CloudroomClient;
    const error = await new Promise<string | undefined>((resolve) => copyProject(harness.deps, client, { threadId: "thr_hooks", workspace: "cloud", key: "hooks", localPath: mac, repository: "https://github.com/acme/app", clone: true, copyAll: false, teleport: true, resumed: true }, resolve));
    expect(error).toMatch(/arrived after you may have started working.*These hook scripts are Git-ignored and weren't copied: .*`\.claude\/hooks\/guard\.py`.*blocked in Cloud\.$/);
    expect(error!.length).toBeLessThanOrEqual(500);
    // A copy that succeeds shows the warning in the app (ProjectCopyNotice).
    const { host } = seedHostSession(harness.deps, { id: "host_hooks" });
    const { id } = createThread(harness.deps.db, harness.deps.hub, { executionTarget: "cloud", projectId: seedProjectWithSource(harness.deps, { hostId: host.id, path: mac }).project.id, providerId: "claude-code", status: "idle" });
    copyProject(harness.deps, client, { threadId: id, workspace: "cloud-ok", key: "hooks-ok", localPath: mac, repository: null, clone: false, copyAll: true, teleport: false });
    await vi.waitFor(() => expect(projectCopyProgress(harness.deps.db, id)).toMatchObject({ phase: "complete", warning: expect.stringContaining("`.claude/hooks/guard.py`") }));
    // A later `.env`-only copy with no warning replaces it, so no stale warning stays.
    rmSync(join(mac, ".claude/settings.json"));
    copyProject(harness.deps, client, { threadId: id, workspace: "cloud-ok", key: "hooks-env", localPath: mac, repository: null, clone: false, copyAll: false, teleport: false });
    await vi.waitFor(() => expect(projectCopyProgress(harness.deps.db, id)).toEqual({ phase: "complete", completed: 0, total: 0 }));
    // A warning never replaces another copy's status, such as a paused one.
    writeFileSync(join(mac, ".claude/settings.json"), JSON.stringify(settings));
    saveProjectCopyProgress(harness.deps.db, id, { phase: "waiting", completed: 0, total: 0 });
    await new Promise((resolve) => copyProject(harness.deps, client, { threadId: id, workspace: "cloud-ok", key: "hooks-error", localPath: mac, repository: null, clone: false, copyAll: false, teleport: false }, () => void setTimeout(resolve, 50)));
    expect(projectCopyProgress(harness.deps.db, id)?.phase).toBe("waiting");
  } finally {
    rmSync(root, { recursive: true, force: true });
    await harness.cleanup();
  }
});

it.skipIf(process.platform !== "linux")("an experiment's code comes as files: no clone, history, remote or .env files (docs/scopes/experiments.md)", async () => {
  const harness = await createTestAppHarness();
  const root = mkdtempSync(join(tmpdir(), "cloudroom-experiment-")), commands: string[] = [];
  try {
    // GitHub's archive holds one folder. The sandbox is bash here.
    for (const [path, text] of [["app-1a2b/a.txt", "from GitHub"], ["mac/a.txt", "from here"], ["mac/.env", "KEY=secret"]] as const) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    execFileSync("tar", ["-czf", join(root, "code.tgz"), "-C", root, "app-1a2b"]);
    const client = {
      workspace: async (folder: string) => ({ path: join(root, folder) }),
      alive: async () => {},
      runOnVm: async ({ command, stdin }: { command: string; stdin?: string }, _signal?: AbortSignal, bytes?: Uint8Array) => {
        commands.push(command);
        const result = spawnSync("bash", ["-c", command], { cwd: root, input: bytes ?? Buffer.from(stdin ?? "", "hex") });
        return { code: result.status ?? 1, stdout: result.stdout.toString("hex"), stderr: result.stderr.toString("hex") };
      },
    } as unknown as CloudroomClient;
    const copied = async (workspace: string, repository: string | null) => {
      const error = await new Promise((resolve) => copyProject(harness.deps, client, { threadId: "thr_exp", workspace, key: workspace, localPath: join(root, "mac"), repository, clone: repository !== null, copyAll: repository === null, teleport: false, noEnv: true, experiment: true, codeLink: async () => `file://${root}/code.tgz` }, resolve));
      const git = (...args: string[]) => execFileSync("git", ["-C", join(root, workspace), ...args]).toString().trim();
      return [error, git("branch", "--show-current"), git("remote"), git("log", "--format=%s"), git("ls-files"), readFileSync(join(root, workspace, "a.txt"), "utf8")];
    };
    expect(await copied("github", "https://github.com/acme/app")).toEqual([undefined, "main", "", "start", "a.txt", "from GitHub"]);
    // The link opens the code, so it never lands in a command, which Core's diagnostics keep.
    expect(commands.join("\n")).not.toMatch(/git clone|code\.tgz/);
    // A small project that is not on GitHub is uploaded instead.
    expect(await copied("files", null)).toEqual([undefined, "main", "", "start", "a.txt", "from here"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    await harness.cleanup();
  }
});

it("Cloud threads started together share one scan of their project folder, and a later one scans again (#267)", async () => {
  const root = mkdtempSync(join(tmpdir(), "cloudroom-project-copy-"));
  try {
    writeFileSync(join(root, ".env"), "x");
    const together = await Promise.all(Array.from({ length: 20 }, () => localFiles(root, "env")));
    expect(new Set(together).size).toBe(1);
    writeFileSync(join(root, ".env.local"), "x");
    expect((await localFiles(root, "env")).sort()).toEqual([".env", ".env.local"]);
    // A scan older than the window (as a stalled one would be) is not joined: a later call runs and finishes on its own.
    const stalled = localFiles(root, "all");
    const later = performance.now() + 6_000;
    vi.spyOn(performance, "now").mockReturnValue(later);
    const own = localFiles(root, "all");
    expect(own).not.toBe(stalled);
    expect((await own).sort()).toEqual([".env", ".env.local"]);
    await stalled;
  } finally {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  }
});

it("packs non-ASCII and long file names so the sandbox's tar unpacks them unchanged, as Windows' tar.exe couldn't (#2224)", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cloudroom-project-copy-")));
  const files = ["docs/Financiën.md", `src/${"lang-".repeat(30)}.ts`, "😀 notes.txt"];
  try {
    for (const path of files) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), path);
    }
    await pack(root, files, join(root, "out.tgz"));
    mkdirSync(join(root, "cloud"));
    execFileSync("tar", ["-xzf", join(root, "out.tgz"), "-C", join(root, "cloud")]);
    expect(files.map((path) => readFileSync(join(root, "cloud", path), "utf8"))).toEqual(files);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("copies a non-repo-root project's .env files only from its root and the roots of nested repos (#140)", async () => {
  const root = mkdtempSync(join(tmpdir(), "cloudroom-project-copy-"));
  try {
    for (const path of [".env", "app.js", "secrets/.env.prod", "tools/config/.env.local", "api/.git/HEAD", "api/.env.production", "api/src/.env", "web/.git", "web/.env"]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), "x");
    }
    expect((await localFiles(root, "env")).sort()).toEqual([".env", "api/.env.production", "web/.env"]);
    expect((await localFiles(root, "all")).sort()).toEqual([".env", "api/.env.production", "app.js", "web/.env"]);
    // But a home folder, or a GitHub project's folder that is no checkout of it, sends none (#1120).
    expect([envRefusal(homedir(), null), envRefusal(root, "https://github.com/a/b"), envRefusal(root, null), envRefusal(join(root, "api"), "https://github.com/a/b")].map(Boolean)).toEqual([true, true, false, false]);

    // A project folder inside another Git checkout is listed by Git, but gets the same rule.
    const inner = join(root, "checkout/workspace");
    for (const path of [".env", "secrets/.env.production", "config/.env.local"]) {
      mkdirSync(dirname(join(inner, path)), { recursive: true });
      writeFileSync(join(inner, path), "x");
    }
    execFileSync("git", ["init", "-q", join(root, "checkout")]);
    writeFileSync(join(root, "checkout/.gitignore"), ".env*\n");
    expect((await localFiles(inner, "env")).sort()).toEqual([".env"]);

    // An untracked `.env` link that can never work in Cloud stays here: an absolute one, or one out of the checkout, or out
    // of a folder in none. One to a new untracked file in the checkout still goes, and so does one Git tracks (#1370).
    symlinkSync("/Users/a/.env", join(root, ".env.local"));
    symlinkSync("../../.env", join(root, "checkout/.env.up"));
    symlinkSync("/Users/a/.env", join(root, "checkout/.env.example"));
    symlinkSync("config/dev.env", join(inner, ".env.dev"));
    symlinkSync("../../.env", join(inner, ".env.out"));
    symlinkSync("/Users/a/.env", join(inner, ".env.kept"));
    writeFileSync(join(inner, "config/dev.env"), "x");
    execFileSync("git", ["-C", join(root, "checkout"), "add", "-f", ".env.example", "workspace/.env.kept"]);
    expect((await localFiles(root, "env")).sort()).toEqual([".env", "api/.env.production", "checkout/.env.example", "web/.env"]);
    expect((await localFiles(inner, "env")).sort()).toEqual([".env", ".env.dev", ".env.kept"]);

    // Git failing in a subfolder opened through a symlink must not drop a loop's link to its parent.
    const alias = join(root, "alias");
    symlinkSync(inner, alias, "dir");
    symlinkSync("../.env.shared", join(inner, ".env.shared"));
    vi.stubEnv("GIT_DIR", join(root, "missing"));
    try {
      expect(await localFiles(alias, "env")).toContain(".env.shared");
    } finally {
      vi.unstubAllEnvs();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("sends a Cloud loop run's child no .env files when the run didn't pick them (ADR 0342)", async () => {
  const harness = await createTestAppHarness();
  const root = mkdtempSync(join(tmpdir(), "cloudroom-project-copy-"));
  try {
    writeFileSync(join(root, ".env"), "SECRET=1\n");
    writeFileSync(join(root, ".env.local"), "SECRET=2\n");
    writeFileSync(join(root, "app.js"), "ok\n");
    // The fake Core keeps every uploaded piece; the last command unpacks them.
    const pieces: Buffer[] = [], beats: string[] = [];
    const client = {
      workspace: async () => ({ path: "/code/project" }),
      alive: async (id: string) => { beats.push(id); },
      runOnVm: async (_input: unknown, _signal?: AbortSignal, bytes?: Uint8Array) => { if (bytes?.length) pieces.push(Buffer.from(bytes)); return { code: 0, stdout: "", stderr: "" }; },
    } as unknown as CloudroomClient;
    const copied = (noEnv: boolean) => new Promise<string[]>((resolve, reject) => {
      pieces.length = 0;
      copyProject(harness.deps, client, { threadId: "thr_child", workspace: "w", key: `copy-${noEnv}`, localPath: root, repository: null, clone: false, copyAll: true, teleport: false, ...(noEnv ? { noEnv } : {}) }, (error) => {
        if (error) return reject(new Error(error));
        const archive = join(root, "..", `${noEnv}.tgz`);
        writeFileSync(archive, Buffer.concat(pieces));
        resolve(execFileSync("tar", ["-tzf", archive]).toString().split("\n").filter(Boolean).map(path => path.replace(/^\.\//, "")).sort());
        rmSync(archive, { force: true });
      });
    });
    expect(await copied(true)).toEqual(["app.js"]);
    expect(await copied(false)).toEqual([".env", ".env.local", "app.js"]);
    // Without this heartbeat, `room-cli files wait` can't tell that this computer went offline (#2168).
    expect(beats).toContain("w");
  } finally {
    rmSync(root, { recursive: true, force: true });
    await harness.cleanup();
  }
});

it("a large project Cloud can't clone sends its skills with its .env files, so its slash commands work (#4243)", async () => {
  const harness = await createTestAppHarness();
  const root = mkdtempSync(join(tmpdir(), "cloudroom-project-copy-")), outside = mkdtempSync(join(tmpdir(), "cloudroom-outside-"));
  try {
    execFileSync("bash", ["-c", "git init -q && git remote add origin https://git.example.com/acme/app.git"], { cwd: root });
    for (const path of [".claude/skills/deploy/SKILL.md", ".agents/skills/review/SKILL.md", ".claude/settings.json", "big1.bin", "big2.bin"]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), "x");
    }
    // Over the 50 MB a whole upload allows.
    for (const path of ["big1.bin", "big2.bin"]) truncateSync(join(root, path), 30 * 1024 * 1024);
    const { deps } = harness, { host } = seedHostSession(deps, { id: "host_skills" });
    seedPrimaryHost(deps, host.id);
    const thread = createThread(deps.db, deps.hub, { executionTarget: "cloud", projectId: seedProjectWithSource(deps, { hostId: host.id, path: root }).project.id, providerId: "claude", status: "idle" });
    const pieces: Buffer[] = [], skills = [".agents/skills/review/SKILL.md", ".claude/skills/deploy/SKILL.md"];
    const client = {
      workspace: async () => ({ path: "/code/app" }),
      runOnVm: async (_input: unknown, _signal?: AbortSignal, bytes?: Uint8Array) => { if (bytes?.length) pieces.push(Buffer.from(bytes)); return { code: 0, stdout: "", stderr: "" }; },
    } as unknown as CloudroomClient;
    // Skills alone are worth a copy, without any .env file.
    const job = await planProjectCopyOrThrow(deps, client, thread.id, "w", { key: "skills", keyList: async () => null });
    expect(job).toMatchObject({ repository: null, clone: false, copyAll: false });
    writeFileSync(join(root, ".env"), "S=1\n");
    await new Promise<void>((resolve) => copyProject(deps, client, job!, () => resolve()));
    // The .env files first, then the skills in their own archive.
    expect(pieces.map((piece) => execFileSync("tar", ["-tz"], { input: piece }).toString().split("\n").filter(Boolean).sort())).toEqual([[".env"], skills]);
    // A checkout Git can't list sends none, rather than walk past its ignores.
    writeFileSync(join(root, ".git/index"), "bad");
    expect(await skillFiles(root)).toEqual([]);
    // A folder without Git lists them too, but never through a link out of the project.
    rmSync(join(root, ".git"), { recursive: true });
    const paths = async () => (await skillFiles(root)).sort();
    expect(await paths()).toEqual(skills);
    // A checkout nested in a skill folder is skipped whole, since its ignores aren't read.
    mkdirSync(join(root, ".claude/skills/vendored/.git"), { recursive: true });
    writeFileSync(join(root, ".claude/skills/vendored/SKILL.md"), "x");
    expect(await paths()).toEqual(skills);
    // A file that grew past the 10 MB cap since it was listed is left out, so the cap holds, and the others still go.
    const archive = join(outside, "skills.tgz"), listed = await skillFiles(root);
    truncateSync(join(root, ".agents/skills/review/SKILL.md"), 11 * 1024 * 1024);
    expect(await packSkills(root, archive, listed)).toBe(true);
    expect(execFileSync("tar", ["-tzf", archive]).toString().trim()).toBe(".claude/skills/deploy/SKILL.md");
    writeFileSync(join(root, ".agents/skills/review/SKILL.md"), "x");
    rmSync(archive);
    // So is a `.agents` that is its own checkout.
    mkdirSync(join(root, ".agents/.git"));
    expect(await paths()).toEqual([".claude/skills/deploy/SKILL.md"]);
    rmSync(join(root, ".agents/skills"), { recursive: true });
    mkdirSync(join(outside, "review"), { recursive: true });
    writeFileSync(join(outside, "review/SKILL.md"), "x");
    symlinkSync(outside, join(root, ".agents/skills"));
    expect(await paths()).toEqual([".claude/skills/deploy/SKILL.md"]);
  } finally {
    rmSync(outside, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    await harness.cleanup();
  }
});

it.skipIf(process.platform !== "linux")("copied .env files stay untracked in a Cloud checkout, and only a commit that adds one is refused (#2824)", async () => {
  const harness = await createTestAppHarness();
  const root = mkdtempSync(join(tmpdir(), "cloudroom-env-guard-"));
  const sh = (folder: string, script: string) => spawnSync("bash", ["-c", `git() { command git -c user.name=t -c user.email=t@t -c commit.gpgsign=false "$@"; }; ${script}`], { cwd: join(root, folder), encoding: "utf8" });
  // The sandbox, run here by bash.
  const client = {
    workspace: async (folder: string) => ({ path: join(root, folder) }),
    alive: async () => {},
    runOnVm: async ({ command, stdin }: { command: string; stdin?: string }, _signal?: AbortSignal, bytes?: Uint8Array) => {
      const result = spawnSync("bash", ["-c", command], { cwd: root, input: bytes ?? Buffer.from(stdin ?? "", "hex") });
      return { code: result.status ?? 1, stdout: result.stdout.toString("hex"), stderr: result.stderr.toString("hex") };
    },
  } as unknown as CloudroomClient;
  const copy = (folder: string) => new Promise<void>((resolve, reject) => copyProject(harness.deps, client, { threadId: "thr_env", workspace: folder, key: folder, localPath: join(root, "mac"), repository: "https://github.com/acme/app", clone: false, copyAll: false, teleport: false }, (error) => (error ? reject(new Error(String(error))) : resolve())));
  try {
    mkdirSync(join(root, "mac/apps/web"), { recursive: true });
    sh("mac", "git init -q && echo a > a.txt && git add a.txt && git commit -qm init && echo S=1 > .env.local && echo S=2 > apps/web/.env.local");
    for (const folder of ["plain", "tracked", "own", "hookspath"]) sh(".", `git clone -q mac ${folder}`);
    sh("tracked", "echo T=1 > .env.local && git add .env.local && git commit -qm tracked");
    // The project's own hooks: one husky 4 or yorkie installs, and one core.hooksPath picks.
    const hooks = { own: ".git/hooks/pre-commit", hookspath: ".husky/pre-commit" } as const;
    for (const [folder, hook] of Object.entries(hooks)) sh(folder, `mkdir -p .husky && printf '#!/bin/sh\\necho ${folder} >> .git/ran\\n' > ${hook} && chmod +x ${hook}`);
    sh("hookspath", "git config core.hooksPath .husky");
    mkdirSync(join(root, "nogit"));
    for (const folder of ["plain", "tracked", "own", "hookspath", "nogit"]) await copy(folder);

    expect(sh("plain", "git status --porcelain -uall").stdout).toBe("?? .env.local\n?? apps/web/.env.local\n");
    const refused = sh("plain", "git add -A && git commit -qm leak");
    expect([refused.status, refused.stderr]).toEqual([1, expect.stringContaining("Cloudroom: .env.local is a .env file Cloudroom copied here")]);
    // A merge that brings another branch's tracked .env.local commits, as does a tracked one's edit.
    expect(sh("plain", "git reset -q && rm .env.local && git checkout -qb other && echo X=1 > .env.local && git add .env.local && git commit -qm other --no-verify && git checkout -q - && echo b > a.txt && git commit -qam b && git merge -q --no-commit other && git commit -qm merged").status).toBe(0);
    expect(sh("tracked", "echo T=2 > .env.local && git commit -qam edit").status).toBe(0);
    // No hook file of the project's is written, so husky can still install its own. One there stays and runs too.
    expect(sh("plain", "ls .git/hooks/pre-commit").status).not.toBe(0);
    for (const [folder, hook] of Object.entries(hooks)) {
      const result = sh(folder, `git add -A && git commit -qm leak; echo $?; cat .git/ran ${hook}`);
      expect([result.stdout, result.stderr]).toEqual([`1\n${folder}\n#!/bin/sh\necho ${folder} >> .git/ran\n`, expect.stringContaining("Cloudroom: .env.local")]);
    }
    // A folder without Git gets nothing.
    expect(sh("nogit", "ls -A").stdout).toBe(".env.local\napps\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
    await harness.cleanup();
  }
});

it("removes GitHub tokens from a failed clone's Git output before it is shown (#1847)", () => {
  // Fake tokens only. Git echoes a credential helper's malformed line verbatim; the Mac's own token is removed wherever it is.
  const stderr = [
    "warning: invalid credential line: gho_EXAMPLE_NOT_A_REAL_TOKEN",
    "warning: url has a password: https://x:FAKE-mac-login-1234@github.com/o/r",
    "fatal: could not read Password for 'https://FAKEtokenOnly42@github.com': terminal prompts disabled",
    "remote: ghs_12345_eyJFAKEheader0.eyJFAKEpayload0.FAKE-sig_value0 and Authorization: Basic eC1hY2Nlc3MtdG9rZW46RkFLRQ==",
    "fatal: Authentication failed for 'https://github.com/o/r.git/'",
    "see https://user:pa'ssFAKE@example.org/x or https://example.org?email=a@b.org",
  ].join("\n");
  const safe = redactSecrets(stderr, ["FAKE-mac-login-1234", ""]);
  expect(safe).not.toMatch(/gho_|FAKE|eyJ|eC1h/);
  expect(safe).toContain("invalid credential line: [secret removed]");
  expect(safe).toContain("could not read Password for 'https://[secret removed]@github.com'");
  expect(safe).toContain("Authentication failed for 'https://github.com/o/r.git/'");
  // A whole login, apostrophes included, but never an `@` past the host, like a query's email.
  expect(safe).toContain("see https://[secret removed]@example.org/x or https://example.org?email=a@b.org");
});

it("a clone whose checkout fails names the cause Git gave, not the footer after it, without URL secrets (#3784)", () => {
  const footer = ["warning: Clone succeeded, but checkout failed.", "You can inspect what was checked out with 'git status'", "and retry with 'git restore --source=HEAD :/'"];
  // Fake secrets only.
  const id = "4".repeat(64), signed = `https://lfs.example/o/r/${id}?X-Amz-Signature=FAKEsig&token=FAKEtok#FAKEfrag`;
  const lfs = gitSaid([`Error downloading object: big.bin (4444444): Smudge error: Error downloading big.bin (${id}): Get ${signed} [404] Object does not exist on the server`,
    `Errors logged to '/code/${"p".repeat(120)}.cloudroom-clone/.git/lfs/logs/1.log'.`, "Use `git lfs logs last` to view the log.", "error: external filter 'git-lfs filter-process' failed", `fatal: big.bin: smudge filter lfs failed for http:///user:FAKE@host/repo/ '/objects/sample?sig=FAKE two' (${signed}).`, ...footer].join("\n"));
  expect(lfs).toMatch(/^Error downloading object: .* \[link hidden\] \[404\] Object does not exist on the server\n[\s\S]*fatal: big\.bin: smudge filter lfs failed for \[link hidden\] '\[link hidden\] two' \[link hidden\]$/);
  expect(lfs).not.toMatch(/FAKE/);
  // Punctuation after a link is hidden too; only a quote stays, so cloneHint's /repository .*not found/ still finds Git's line.
  expect(gitSaid("fatal: repository 'https://x:ghp_FAKE@github.com/o/r/'' not found")).toBe("fatal: repository '[link hidden]' not found");
  expect(gitSaid("redirected to http://h/r?proof=FAKE..:;) and https://gitlab.com/o/r?private_token=glpat-FAKEFAKEFAKEFAKE...\nfatal: repository 'https://x:ghp_FAKE@github.com/o/r/' not found"))
    .toBe("redirected to [link hidden] and [link hidden]\nfatal: repository '[link hidden]' not found");
  expect(gitSaid([`error: unable to create file ${"a".repeat(300)}.txt: File name too long`, "fatal: unable to checkout working tree", ...footer].join("\n"))).toMatch(/File name too long\nfatal: unable to checkout working tree$/);
  // All Git said stays, as before.
  expect(gitSaid(footer.join("\n"))).toBe(footer.join("\n"));
});

it("warming a project syncs an origin added later, only for this computer's folder (#5420)", async () => {
  const harness = await createTestAppHarness();
  const root = mkdtempSync(join(tmpdir(), "cloudroom-project-copy-"));
  try {
    const { deps } = harness;
    const { host } = seedHostSession(deps, { id: "host_mine" });
    const { host: other } = seedHostSession(deps, { id: "host_other" });
    seedPrimaryHost(deps, host.id);
    const { project } = seedProjectWithSource(deps, { hostId: host.id, path: root });
    const { project: elsewhere } = seedProjectWithSource(deps, { hostId: other.id, path: root, name: "Other" });
    const { sandboxes } = cloudroom(deps);
    vi.spyOn(sandboxes, "account").mockResolvedValue({ website: "http://localhost", userId: "test", token: "fixture" });
    const sync = vi.spyOn(sandboxes, "projects").mockResolvedValue({});
    execFileSync("git", ["-C", root, "init", "-q"]);
    execFileSync("git", ["-C", root, "remote", "add", "origin", "git@github.com:example/app.git"]);

    await refreshProjectRemote(deps, elsewhere.id);
    expect(getProject(deps.db, elsewhere.id)?.gitRemoteUrl).toBeNull();
    await refreshProjectRemote(deps, project.id);
    expect(sync).toHaveBeenCalledWith({ action: "upsert", project: expect.objectContaining({ project_id: project.id, repository: "https://github.com/example/app" }) });
    expect(sync).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
    await harness.cleanup();
  }
});

it("a project folder on this computer decides its repo: its own checkout's origin is saved, not the repo it was added inside (#1850) or an old one (#2548)", async () => {
  const harness = await createTestAppHarness();
  const root = mkdtempSync(join(tmpdir(), "cloudroom-project-copy-"));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args]);
  try {
    const app = join(root, "app");
    mkdirSync(app);
    git(root, "init", "-q");
    git(root, "remote", "add", "origin", "https://github.com/example/outer.git");
    const { deps } = harness;
    const { host: mine } = seedHostSession(deps, { id: "host_mine" });
    const { host: other } = seedHostSession(deps, { id: "host_other" });
    seedPrimaryHost(deps, mine.id);
    // Both added while `app` was a plain subfolder, so the outer repo's remote was saved (here in another form).
    const [here, elsewhere] = [mine, other].map(({ id }) => {
      const { project } = seedProjectWithSource(deps, { hostId: id, path: app, name: id });
      setProjectGithubRepo(deps.db, deps.hub, project.id, { githubRepoId: 1, gitRemoteUrl: "git@github.com:Example/Outer" });
      return { project, thread: createThread(deps.db, deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" }) };
    });
    const client = { workspace: async () => null } as unknown as CloudroomClient;
    const repository = async (thread: { id: string }) => (await planProjectCopyOrThrow(deps, client, thread.id, "w"))?.repository ?? null;
    const saved = (project: { id: string }) => { const row = getProject(deps.db, project.id); return [row?.gitRemoteUrl, row?.githubRepoId]; };

    expect(await repository(here!.thread)).toBe("https://github.com/Example/Outer");
    // Its own repo without an origin changes nothing yet.
    git(app, "init", "-q");
    await refreshProjectRemote(deps, here!.project.id);
    expect(saved(here!.project)).toEqual(["git@github.com:Example/Outer", 1]);
    expect(await repository(here!.thread)).toBe("https://github.com/Example/Outer");
    // Warming the sandbox saves the fix first, so its template, loops and sync read it too.
    git(app, "remote", "add", "origin", "git@github.com:example/app.git");
    await refreshProjectRemote(deps, here!.project.id);
    expect(saved(here!.project)).toEqual(["git@github.com:example/app.git", null]);
    expect(await repository(here!.thread)).toBe("https://github.com/example/app");
    // A rename check that looked up the old repo before the fix can't put it back.
    setProjectGithubRepo(deps.db, deps.hub, here!.project.id, { githubRepoId: 1, gitRemoteUrl: "git@github.com:Example/Outer" }, "git@github.com:Example/Outer");
    expect(saved(here!.project)).toEqual(["git@github.com:example/app.git", null]);
    // A remote saved while the folder was being checked wins.
    replaceProjectGitRemoteUrl(deps.db, deps.hub, here!.project.id, "git@github.com:example/app.git", "https://github.com/example/newer.git");
    expect(await projectRemote(deps, { id: here!.project.id, gitRemoteUrl: "git@github.com:Example/Outer" }, app)).toBe("https://github.com/example/newer.git");
    expect(saved(here!.project)).toEqual(["https://github.com/example/newer.git", null]);
    // Any later change to the folder's origin, like a split repo, is saved too, and stays a move for the website until
    // a warm-up sends it, whatever saved it: here a new thread's copy (#2548).
    movedRepos.clear();
    git(app, "remote", "set-url", "origin", "git@github.com:example/split.git");
    expect(await repository(here!.thread)).toBe("https://github.com/example/split");
    expect(saved(here!.project)).toEqual(["git@github.com:example/split.git", null]);
    await refreshProjectRemote(deps, here!.project.id);
    expect([...movedRepos]).toEqual([here!.project.id]);
    // Another computer's folder path that also exists here is left alone.
    expect(await repository(elsewhere!.thread)).toBe("https://github.com/Example/Outer");
    expect(saved(elsewhere!.project)).toEqual(["git@github.com:Example/Outer", 1]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    await harness.cleanup();
  }
});

it("a project whose GitHub origin has a token saves it clean and copies as a GitHub project, like its template (#2190)", async () => {
  const harness = await createTestAppHarness();
  const app = mkdtempSync(join(tmpdir(), "cloudroom-project-copy-"));
  try {
    execFileSync("git", ["-C", app, "init", "-q"]);
    execFileSync("git", ["-C", app, "remote", "add", "origin", "https://alice:FAKE_TOKEN@github.com/example/app.git"]);
    writeFileSync(join(app, ".env"), "A=1\n");
    const { deps } = harness;
    const { host } = seedHostSession(deps, { id: "host_token" });
    seedPrimaryHost(deps, host.id);
    const { project } = seedProjectWithSource(deps, { hostId: host.id, path: app });
    const thread = createThread(deps.db, deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" });
    // A new Cloud thread reads the note first, which saves the remote.
    expect(await localProjectNote(deps, project.id)).toBeUndefined();
    const saved = getProject(deps.db, project.id)?.gitRemoteUrl ?? null;
    expect(saved).toBe("https://github.com/example/app.git");
    // The template (sandboxProject) clones githubRepository(saved); the copy must agree, empty folder or pre-cloned.
    const plan = (filled: boolean) => planProjectCopyOrThrow(deps, { workspace: async () => ({ path: "/w" }), runOnVm: async () => ({ code: filled ? 1 : 0 }) } as unknown as CloudroomClient, thread.id, "w", { keyList: async () => null });
    expect(await plan(false)).toMatchObject({ repository: githubRepository(saved), clone: true, copyAll: false });
    expect(await plan(true)).toMatchObject({ repository: githubRepository(saved), clone: false, copyAll: false });
    // A project with neither a local folder on this machine nor a GitHub remote skips /v1/workspaces altogether.
    const { project: emptyProject } = seedProjectWithSource(deps, { hostId: host.id, path: join(app, "missing") });
    const emptyThread = createThread(deps.db, deps.hub, { executionTarget: "cloud", projectId: emptyProject.id, providerId: "codex", status: "idle" });
    let workspaceChecked = false;
    expect(await planProjectCopyOrThrow(deps, { workspace: async () => { workspaceChecked = true; return null; } } as unknown as CloudroomClient, emptyThread.id, "w")).toBeNull();
    expect(workspaceChecked).toBe(false);
  } finally {
    rmSync(app, { recursive: true, force: true });
    await harness.cleanup();
  }
});

it("a lost session's copy plan asks for its key list only with a folder here to send, and never waits past 10 seconds (ADR 0160)", async () => {
  const harness = await createTestAppHarness();
  const folder = mkdtempSync(join(tmpdir(), "cloudroom-project-copy-"));
  try {
    const { deps } = harness;
    const { host } = seedHostSession(deps, { id: "host_slow" });
    seedPrimaryHost(deps, host.id);
    // The website never answers.
    let asked = () => {};
    const asking = new Promise<void>((resolve) => { asked = resolve; });
    const keyList = vi.fn(() => { asked(); return new Promise<null>(() => {}); });
    const plan = (path: string, githubRepoId: number) => {
      const { project } = seedProjectWithSource(deps, { hostId: host.id, path });
      setProjectGithubRepo(deps.db, deps.hub, project.id, { githubRepoId, gitRemoteUrl: "https://github.com/example/app" });
      const thread = createThread(deps.db, deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" });
      return planNewProjectCopy(deps, { workspace: async () => null } as unknown as CloudroomClient, thread.id, "w", { key: thread.id, keyList });
    };
    expect(await plan(join(folder, "missing"), 1)).toMatchObject({ clone: true, localPath: null });
    expect(keyList).not.toHaveBeenCalled();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const slow = plan(folder, 2);
    await asking;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await slow).toMatchObject({ clone: true, localPath: folder, noEnv: true });
  } finally {
    vi.useRealTimers();
    rmSync(folder, { recursive: true, force: true });
    await harness.cleanup();
  }
});

it.skipIf(process.platform === "win32")("slow Git on this computer never uses up the sandbox's time, and holds a new thread's note for 2 seconds at most (ADR 0160)", async () => {
  const harness = await createTestAppHarness();
  const folder = mkdtempSync(join(tmpdir(), "cloudroom-slow-git-"));
  try {
    const { deps } = harness;
    const { host } = seedHostSession(deps, { id: "host_slow_git" });
    seedPrimaryHost(deps, host.id);
    const seed = (name: string, remote: string | null) => {
      mkdirSync(join(folder, name));
      const { project } = seedProjectWithSource(deps, { hostId: host.id, path: join(folder, name) });
      if (remote) setProjectGithubRepo(deps.db, deps.hub, project.id, { githubRepoId: 1, gitRemoteUrl: remote });
      return project;
    };
    const github = seed("github", "https://github.com/example/app"), plain = seed("plain", null);
    const thread = createThread(deps.db, deps.hub, { executionTarget: "cloud", projectId: github.id, providerId: "codex", status: "idle" });
    mkdirSync(join(folder, "bin"));
    writeFileSync(join(folder, "bin", "git"), `#!/bin/sh\ncase "$*" in *"remote get-url origin") sleep "$SLOW_GIT";; esac\nPATH='${process.env.PATH}' exec git "$@"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${join(folder, "bin")}:${process.env.PATH}`);
    // The sandbox's 6 seconds are 300 ms here, and Git takes longer than that.
    vi.stubEnv("SLOW_GIT", "0.6");
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(Math.ceil(ms / 20)));
    const workspace = vi.fn(async (_: string, signal?: AbortSignal) => { signal?.throwIfAborted(); return null; });
    expect(await planNewProjectCopy(deps, { workspace } as unknown as CloudroomClient, thread.id, "w", { key: thread.id, keyList: async () => null })).toMatchObject({ clone: true });
    expect(workspace).toHaveBeenCalledOnce();
    vi.stubEnv("SLOW_GIT", "4");
    const began = Date.now();
    expect(await Promise.all([localProjectNote(deps, github.id), localProjectNote(deps, plain.id)])).toEqual([undefined, expect.stringMatching(/^This project has no supported Git remote saved, and its folder was too slow to check.*room-cli mac pull/)]);
    expect(Date.now() - began).toBeLessThan(3_500);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
    await harness.cleanup();
  }
});

it("parseGhHostsLogin only reads github.com entries and never crosses into other hosts", () => {
  expect(parseGhHostsLogin("github.com:\n    user: alice\n")).toEqual({ found: true, user: "alice" });
  expect(parseGhHostsLogin("github.com:\n    oauth_token: gho_fake\n")).toEqual({ found: true, user: null });
  expect(parseGhHostsLogin("github.com:\n    git_protocol: https\nenterprise.example.com:\n    oauth_token: gho_other\n")).toEqual({ found: false, user: null });
  expect(parseGhHostsLogin("")).toEqual({ found: false, user: null });
});

it("explicitRetry surfaces non-login clone errors instead of quietly completing, and retryCopy refreshes the owning sandbox", async () => {
  const harness = await createTestAppHarness();
  const root = mkdtempSync(join(tmpdir(), "cloudroom-retry-copy-"));
  const service = cloudroom(harness.deps);
  try {
    const { deps } = harness;
    const { host } = seedHostSession(deps, { id: "host_retry" });
    seedPrimaryHost(deps, host.id);
    const { project } = seedProjectWithSource(deps, { hostId: host.id, path: root });
    setProjectGithubRepo(deps.db, deps.hub, project.id, { githubRepoId: 2, gitRemoteUrl: "https://github.com/acme/private.git" });
    const thread = createThread(deps.db, deps.hub, { executionTarget: "cloud", projectId: project.id, providerId: "codex", status: "idle" });

    // 1. explicitRetry reports phase="error" even when a local project folder exists and clone fails for a non-login reason.
    const failingClient = {
      workspace: async () => ({ path: "/code/private" }),
      alive: async () => {},
      runOnVm: async ({ command }: { command: string }) => {
        if (command.includes("git clone")) {
          return { code: 1, stdout: Buffer.from("\x1dalice").toString("hex"), stderr: Buffer.from("remote: Repository not found.").toString("hex") };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    } as unknown as CloudroomClient;
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void) => { fn(); return 0 as unknown as ReturnType<typeof setTimeout>; }) as typeof setTimeout;
    try {
      await new Promise<void>((resolve) => {
        copyProject(deps, failingClient, {
          threadId: thread.id, workspace: "bb_proj", key: "retry-explicit", localPath: root,
          repository: "https://github.com/acme/private", clone: true, copyAll: false, teleport: false, explicitRetry: true,
        }, () => resolve());
      });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    const afterFail = projectCopyProgress(deps.db, thread.id);
    expect(afterFail?.phase).toBe("error");
    expect(afterFail?.error).toContain("can't see this repository");

    // 2. retryCopy on a shared-sandbox child refreshes the owning parent sandbox and clears stale error when folder already has files.
    deps.db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl: "sandbox:thr_parent_box", sessionId: "cr_child", startRequestId: "req_1", model: "test", reasoning: "medium" }).run();
    deps.db.insert(cloudroomCommands).values({ id: `first_${thread.id}`, threadId: thread.id, command: "prompt", state: "completed", input: JSON.stringify({ workspace: "bb_proj" }), createdAt: Date.now() }).run();
    saveProjectCopyProgress(deps.db, thread.id, { phase: "error", completed: 0, total: 0, error: "Cloud sandboxes have no working GitHub login." });
    const refreshed: string[] = [];
    service.sandboxes.refreshGithub = async (target: string) => { refreshed.push(target); };
    (service as unknown as { rt: { client: () => Promise<CloudroomClient> } }).rt.client = async () => ({
      workspace: async () => ({ path: "/code/private" }),
      runOnVm: async () => ({ code: 1, stdout: "", stderr: "" }), // folder already has files
    } as unknown as CloudroomClient);
    const result = await service.retryCopy(thread.id);
    expect(result).toEqual({ status: "folder_not_empty" });
    expect(refreshed).toEqual(["thr_parent_box"]);
    expect(projectCopyProgress(deps.db, thread.id)?.phase).toBe("complete");
  } finally {
    service.stop();
    rmSync(root, { recursive: true, force: true });
    await harness.cleanup();
  }
});

it.skipIf(process.platform !== "linux")("Teleport to Cloud puts a monorepo package's staged, unstaged and .env files under its folder in the clone (#626)", async () => {
  const harness = await createTestAppHarness();
  const root = mkdtempSync(join(tmpdir(), "cloudroom-monorepo-copy-"));
  const sh = (folder: string, script: string) => spawnSync("bash", ["-c", `git() { command git -c user.name=t -c user.email=t@t -c commit.gpgsign=false "$@"; }; ${script}`], { cwd: join(root, folder), encoding: "utf8" });
  const client = {
    workspace: async (folder: string) => ({ path: join(root, folder) }),
    alive: async () => {},
    runOnVm: async ({ command, stdin }: { command: string; stdin?: string }, _signal?: AbortSignal, bytes?: Uint8Array) => {
      const result = spawnSync("bash", ["-c", command], { cwd: root, input: bytes ?? Buffer.from(stdin ?? "", "hex") });
      return { code: result.status ?? 1, stdout: result.stdout.toString("hex"), stderr: result.stderr.toString("hex") };
    },
  } as unknown as CloudroomClient;
  const pkg = join(root, "mac/gems/pkg");
  try {
    mkdirSync(join(pkg, "lib"), { recursive: true });
    sh("mac", "git init -q && echo .env > .gitignore && echo a > gems/pkg/lib/x.rb && echo a > gems/pkg/lib/y.rb && git add . && git commit -qm init");
    sh(".", "git clone -q mac cloud && echo copying > cloud.cloudroom-files");
    sh("mac/gems/pkg", "echo staged > lib/x.rb && git add lib/x.rb && echo unstaged > lib/y.rb && echo S=1 > .env");
    expect((await localFiles(pkg, "changed")).sort()).toEqual([".env", "lib/x.rb", "lib/y.rb"]);
    const prefix = (await repoPlace(pkg))?.prefix;
    expect(prefix).toBe("gems/pkg/");

    await new Promise<void>((resolve, reject) => copyProject(harness.deps, client, { threadId: "thr_mono", workspace: "cloud", key: "cloud", localPath: pkg, repository: "https://github.com/acme/app", clone: true, copyAll: false, teleport: true, prefix }, (error) => (error ? reject(new Error(String(error))) : resolve())));
    expect(sh("cloud", "cat gems/pkg/lib/x.rb gems/pkg/lib/y.rb gems/pkg/.env; ls lib .env 2>&1 >/dev/null | wc -l").stdout).toBe("staged\nunstaged\nS=1\n2\n");
    // The .env commit guard lists the file at its repo path (#2824).
    expect(readFileSync(join(root, "cloud/.git/cloudroom-env-files"), "utf8")).toBe("gems/pkg/.env\0");
  } finally {
    rmSync(root, { recursive: true, force: true });
    await harness.cleanup();
  }
});
