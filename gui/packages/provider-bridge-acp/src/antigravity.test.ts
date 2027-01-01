import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addAntigravitySkillFolders,
  antigravityExecutorError,
  antigravityManualPromptError,
  blockAntigravityOversizedMedia,
} from "./antigravity.js";

let home: string;
const configPath = () => join(home, ".gemini", "config", "skills.json");
const add = () => addAntigravitySkillFolders("agy", { HOME: home });
const read = async () => JSON.parse(await readFile(configPath(), "utf8"));

describe("addAntigravitySkillFolders", () => {
  afterEach(() => rm(home, { recursive: true, force: true }));

  it("lists existing folders once, by absolute path, and keeps the user's entries", async () => {
    home = await mkdtemp(join(tmpdir(), "agy-skills-"));
    await mkdir(join(home, ".agents", "skills"), { recursive: true });
    await mkdir(join(home, ".claude"), { recursive: true });
    // A second path to the same folder is skipped.
    await symlink(join(home, ".agents", "skills"), join(home, ".claude", "skills"));
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await writeFile(configPath(), JSON.stringify({ inherits: [], entries: [{ path: "/mine" }] }));

    await add();
    await add();

    expect(await read()).toEqual({
      inherits: [],
      entries: [{ path: "/mine" }, { path: join(home, ".agents", "skills") }],
    });
  });

  it("leaves a file it can't read as skills.json alone, and adds nothing without folders", async () => {
    home = await mkdtemp(join(tmpdir(), "agy-skills-"));
    await add();
    await expect(readFile(configPath(), "utf8")).rejects.toThrow();

    await mkdir(join(home, ".agents", "skills"), { recursive: true });
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await writeFile(configPath(), "{ not json");
    await add();
    expect(await readFile(configPath(), "utf8")).toBe("{ not json");
  });
});

describe("antigravityExecutorError", () => {
  it("matches single-line executor errors and ignores normal prose", () => {
    const raw =
      "\n⚠ agent executor error: generating and executing: resolving message[82] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824\n";
    expect(antigravityExecutorError(raw)).toBe(
      "agent executor error: generating and executing: resolving message[82] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824",
    );
    expect(antigravityExecutorError("Here is the error:\n⚠ agent executor error: boom")).toBeUndefined();
    expect(antigravityExecutorError("agent executor error: boom")).toBeUndefined();
  });
});

describe("blockAntigravityOversizedMedia", () => {
  afterEach(() => rm(home, { recursive: true, force: true }));

  it("writes cloudroom-media-guard once and respects enabled: false", async () => {
    if (process.platform === "win32") return;
    home = await mkdtemp(join(tmpdir(), "agy-hooks-"));
    const hooksPath = join(home, ".gemini", "config", "hooks.json");

    await blockAntigravityOversizedMedia("agy", { HOME: home });
    const installed = JSON.parse(await readFile(hooksPath, "utf8")) as {
      "cloudroom-media-guard": { PreToolUse: { hooks: { command: string }[] }[] };
    };
    const command = installed["cloudroom-media-guard"].PreToolUse[0]!.hooks[0]!.command;
    const bigVideo = join(home, "big rec.mov");
    const smallImage = join(home, "shot.png");
    await writeFile(bigVideo, Buffer.alloc(5 * 1024 * 1024));
    await writeFile(smallImage, Buffer.alloc(1024));
    const runHook = (payload: unknown, threadId: string) =>
      JSON.parse(
        execFileSync("sh", ["-c", command], {
          input: JSON.stringify(payload),
          env: { ...process.env, HOME: home, ROOM_THREAD_ID: threadId },
          encoding: "utf8",
        }),
      ) as { decision: string; reason?: string };
    expect(runHook({ toolCall: { name: "read_file", args: { Path: bigVideo } } }, "thr_1").decision).toBe("deny");
    expect(runHook({ toolCall: { name: "read_file", args: { Path: smallImage } } }, "thr_1").decision).toBe("allow");
    expect(runHook({ toolCall: { name: "read_file", args: { Path: bigVideo } } }, "").decision).toBe("allow");

    await writeFile(hooksPath, JSON.stringify({ "cloudroom-media-guard": { enabled: false } }));
    await blockAntigravityOversizedMedia("agy", { HOME: home });
    const kept = JSON.parse(await readFile(hooksPath, "utf8")) as Record<string, unknown>;
    expect(kept["cloudroom-media-guard"]).toEqual({ enabled: false });
  });
});

describe("antigravityManualPromptError", () => {
  let root: string;
  const put = (path: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "{}");
  };
  const refusal = (cwd: string) => antigravityManualPromptError(join(root, cwd));
  afterEach(() => {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  });

  it("names the file agy would run, in the folder or a parent up to the repository root", () => {
    root = mkdtempSync(join(tmpdir(), "agy-project-"));
    put("repo/.git/HEAD");
    put("repo/pkg/.agents/skills/s/SKILL.md");
    put("repo/pkg/.agents/rules/r.md");
    put("repo/pkg/_agents/workflows.json");
    expect(refusal("repo/pkg")).toBeUndefined();
    for (const file of [
      "repo/pkg/.agents/hooks.json",
      "repo/.agent/mcp_config.json",
      "repo/_agents/plugins/p/plugin.json",
      "repo/_agent/plugins.json",
      "repo/.agents/agents/a/agent.md",
      "repo/pkg/.agent/agents.json",
    ]) {
      put(file);
      const named = join(root, ...file.split("/").slice(0, file.includes("/pkg/") ? 4 : 3));
      expect(refusal("repo/pkg")).toContain(`Antigravity can run code from ${named} without asking`);
      rmSync(named, { recursive: true });
    }
    expect(refusal("repo/pkg")).toBeUndefined();
  });

  it("reads the folders agy reads: up to the repository root, or only the folder with no root", () => {
    root = mkdtempSync(join(tmpdir(), "agy-project-"));
    put(".agents/hooks.json");
    mkdirSync(join(root, "pkg"));
    const found = join(root, ".agents/hooks.json");
    expect(refusal("pkg")).toBeUndefined();
    expect(refusal("missing")).toMatch(/^Cloudroom couldn't check .*missing .*\(not a folder\)/);
    // A parent `.git` that isn't a root (no HEAD) still counts.
    mkdirSync(join(root, ".git"));
    expect(refusal("pkg")).toContain(found);
    put(".git/HEAD");
    // A root in the folder stops the walk there. An empty `.git` folder doesn't.
    mkdirSync(join(root, "pkg/.git"));
    expect(refusal("pkg")).toContain(found);
    for (const marker of ["pkg/.jj", "pkg/.hg"]) {
      put(marker);
      expect(refusal("pkg")).toContain(found);
      rmSync(join(root, marker));
      mkdirSync(join(root, marker));
      expect(refusal("pkg")).toBeUndefined();
      rmSync(join(root, marker), { recursive: true });
    }
    put("pkg/.git/HEAD");
    expect(refusal("pkg")).toBeUndefined();
    rmSync(join(root, "pkg/.git"), { recursive: true });
    put("pkg/.git");
    expect(refusal("pkg")).toBeUndefined();
  });

  it("checks the real path of a linked folder", () => {
    root = mkdtempSync(join(tmpdir(), "agy-project-"));
    put("repo/.git/HEAD");
    put("repo/.agents/plugins.json");
    mkdirSync(join(root, "repo/pkg"));
    mkdirSync(join(root, "links"));
    symlinkSync(join(root, "repo/pkg"), join(root, "links/pkg"));
    expect(refusal("links/pkg")).toContain(join(root, "repo/.agents/plugins.json"));
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses when it can't check a folder",
    () => {
      root = mkdtempSync(join(tmpdir(), "agy-project-"));
      put(".git/HEAD");
      mkdirSync(join(root, ".agents"));
      chmodSync(join(root, ".agents"), 0o000);
      expect(refusal(".")).toMatch(/^Cloudroom couldn't check .*\.agents\/hooks\.json/);
      chmodSync(join(root, ".agents"), 0o700);
    },
  );
});
