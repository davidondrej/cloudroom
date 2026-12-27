import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLAUDE_SKILL_PLUGIN_NAME,
  createClaudeSkillPluginsRoot,
  ensureClaudeSkillPlugin,
} from "../skill-plugins.js";

// Lets a test act as another bridge process between two of our fs calls.
const fsHooks = vi.hoisted(() => ({
  beforeSymlink: null as (() => void) | null,
  writes: [] as string[],
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    symlinkSync: (...args: Parameters<typeof fs.symlinkSync>) => {
      const hook = fsHooks.beforeSymlink;
      fsHooks.beforeSymlink = null;
      hook?.();
      fs.symlinkSync(...args);
    },
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      fsHooks.writes.push(String(args[0]));
      fs.writeFileSync(...args);
    },
  };
});

describe("claude skill plugins", () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), "bb-claude-skill-plugins-test-"));
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });

  function stageSkills(name: string): string {
    const root = join(baseDir, `stage-${name}`, "skills");
    mkdirSync(join(root, "demo"), { recursive: true });
    writeFileSync(
      join(root, "demo", "SKILL.md"),
      "---\nname: demo\ndescription: demo\n---\n",
    );
    return root;
  }

  it("assembles a plugin whose skills directory links to the generic root", () => {
    const pluginsRoot = createClaudeSkillPluginsRoot(baseDir);
    const skillsPath = stageSkills("a");
    const pluginPath = ensureClaudeSkillPlugin({
      pluginsRoot,
      root: { id: "global-skills:abc123", path: skillsPath },
    });

    expect(pluginPath.startsWith(pluginsRoot)).toBe(true);
    const manifest = JSON.parse(
      readFileSync(join(pluginPath, ".claude-plugin", "plugin.json"), "utf8"),
    ) as { name: string; skills: string };
    expect(manifest.skills).toBe("./skills");
    expect(manifest.name).toBe(CLAUDE_SKILL_PLUGIN_NAME);
    expect(lstatSync(join(pluginPath, "skills")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(pluginPath, "skills"))).toBe(skillsPath);
    expect(
      readFileSync(join(pluginPath, "skills", "demo", "SKILL.md"), "utf8"),
    ).toContain("name: demo");
  });

  it("is idempotent for a root and re-points the link when the root moves", () => {
    const pluginsRoot = createClaudeSkillPluginsRoot(baseDir);
    const first = stageSkills("a");
    const second = stageSkills("b");
    const pluginPath = ensureClaudeSkillPlugin({
      pluginsRoot,
      root: { id: "r", path: first },
    });
    expect(
      ensureClaudeSkillPlugin({ pluginsRoot, root: { id: "r", path: first } }),
    ).toBe(pluginPath);
    expect(readlinkSync(join(pluginPath, "skills"))).toBe(first);

    const movedPluginPath = ensureClaudeSkillPlugin({
      pluginsRoot,
      root: { id: "r", path: second },
    });
    expect(movedPluginPath).not.toBe(pluginPath);
    expect(readlinkSync(join(movedPluginPath, "skills"))).toBe(second);
  });

  it("keeps the stable name across catalog changes and suffixes only a colliding second root", () => {
    const pluginsRoot = createClaudeSkillPluginsRoot(baseDir);
    const first = stageSkills("a");
    const second = stageSkills("b");
    const nameOf = (pluginPath: string): string =>
      (
        JSON.parse(
          readFileSync(
            join(pluginPath, ".claude-plugin", "plugin.json"),
            "utf8",
          ),
        ) as { name: string }
      ).name;

    expect(
      nameOf(
        ensureClaudeSkillPlugin({
          pluginsRoot,
          root: { id: "global-skills:aaaa", path: first },
        }),
      ),
    ).toBe(CLAUDE_SKILL_PLUGIN_NAME);
    expect(
      nameOf(
        ensureClaudeSkillPlugin({
          pluginsRoot,
          root: { id: "global-skills:bbbb", path: second },
        }),
      ),
    ).toBe(CLAUDE_SKILL_PLUGIN_NAME);

    const takenNames = new Map<string, string>();
    const a = ensureClaudeSkillPlugin({
      pluginsRoot,
      root: { id: "global-skills:aaaa", path: first },
      takenNames,
    });
    const b = ensureClaudeSkillPlugin({
      pluginsRoot,
      root: { id: "global-skills:bbbb", path: second },
      takenNames,
    });
    expect(nameOf(a)).toBe(CLAUDE_SKILL_PLUGIN_NAME);
    expect(nameOf(b)).toMatch(/^cloudroom-[0-9a-f]{8}$/u);
    // A repo's own skills (#4258) keep a stable name beside them.
    expect(
      nameOf(
        ensureClaudeSkillPlugin({
          pluginsRoot,
          root: { id: "project-skills:aaaa", path: second },
          takenNames,
        }),
      ),
    ).toBe("cloudroom-project");
  });

  it("keeps skill base folders across a bridge restart and removes only wrappers whose skills are gone (#3975)", () => {
    const dataDir = join(baseDir, "bridge-data");
    const live = stageSkills("live");
    const gone = stageSkills("gone");
    const first = createClaudeSkillPluginsRoot(dataDir);
    const livePlugin = ensureClaudeSkillPlugin({
      pluginsRoot: first,
      root: { id: "global-skills:live", path: live },
    });
    const gonePlugin = ensureClaudeSkillPlugin({
      pluginsRoot: first,
      root: { id: "global-skills:gone", path: gone },
    });
    // Not wrappers this module made: another name, and a real skills folder.
    const userLink = join(first, "keep-me", "skills");
    mkdirSync(join(first, "keep-me"));
    symlinkSync(join(baseDir, "missing"), userLink);
    const realSkills = join(first, "0123456789abcdef", "skills");
    mkdirSync(realSkills, { recursive: true });
    rmSync(join(baseDir, "stage-gone"), { recursive: true });

    const restarted = createClaudeSkillPluginsRoot(dataDir);
    expect(restarted).toBe(first);
    expect(
      readFileSync(join(livePlugin, "skills", "demo", "SKILL.md"), "utf8"),
    ).toContain("name: demo");
    expect(
      ensureClaudeSkillPlugin({
        pluginsRoot: restarted,
        root: { id: "global-skills:live", path: live },
      }),
    ).toBe(livePlugin);
    expect(existsSync(gonePlugin)).toBe(false);
    expect(lstatSync(userLink).isSymbolicLink()).toBe(true);
    expect(lstatSync(realSkills).isDirectory()).toBe(true);
  });

  it("accepts a link another bridge made first and leaves an unchanged manifest alone", () => {
    const pluginsRoot = createClaudeSkillPluginsRoot(
      join(baseDir, "bridge-data"),
    );
    const skillsPath = stageSkills("a");
    const root = { id: "global-skills:shared", path: skillsPath };
    fsHooks.beforeSymlink = () => {
      ensureClaudeSkillPlugin({ pluginsRoot, root });
    };
    const pluginPath = ensureClaudeSkillPlugin({ pluginsRoot, root });
    expect(readlinkSync(join(pluginPath, "skills"))).toBe(skillsPath);

    fsHooks.writes.length = 0;
    expect(ensureClaudeSkillPlugin({ pluginsRoot, root })).toBe(pluginPath);
    expect(fsHooks.writes).toEqual([]);
  });
});
