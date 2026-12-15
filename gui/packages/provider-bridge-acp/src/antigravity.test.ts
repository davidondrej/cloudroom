import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addAntigravitySkillFolders,
  antigravityExecutorError,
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
