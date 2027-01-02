import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptInput } from "@cloudroom/plugin-sdk/provider-bridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expandClaudeSkillInput } from "../skill-input.js";
import type { SdkSessionOptions } from "../sdk-session.js";

const posix = process.platform !== "win32";

// Lets a test swap a folder for a link right as the skill is opened, after every check, as a racing agent could.
const hooks = vi.hoisted(() => ({
  beforeOpen: undefined as ((path: string) => void) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open = ((...args: Parameters<typeof actual.open>) => {
    hooks.beforeOpen?.(String(args[0]));
    return actual.open(...args);
  }) as typeof actual.open;
  return { ...actual, open };
});

describe("selected Claude skills", () => {
  let home: string;
  let options: SdkSessionOptions;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "bb-claude-skill-input-"));
    mkdirSync(join(home, "project", ".git"), { recursive: true });
    for (const [name, header] of [
      ["native", "model: sonnet\nallowed-tools: Bash"],
      ["plain", "description: plain"],
    ]) {
      mkdirSync(join(home, ".claude", "skills", name), { recursive: true });
      writeFileSync(
        join(home, ".claude", "skills", name, "SKILL.md"),
        `---\nname: ${name}\n${header}\n---\nDo ${name} for $ARGUMENTS.\n`,
      );
    }
    options = {
      cwd: join(home, "project"),
      env: { HOME: home },
    } as unknown as SdkSessionOptions;
  });

  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const tagged = (text: string, ...names: string[]): PromptInput[] => [
    {
      type: "text",
      text,
      mentions: names.map((name) => {
        const start = text.indexOf(`/${name}`);
        return {
          start,
          end: start + name.length + 1,
          resource: { kind: "command", source: "skill", name, origin: "user" },
        };
      }),
    } as PromptInput,
  ];

  it("leaves a leading skill with Claude Code settings for Claude Code to run", async () => {
    const output = await expandClaudeSkillInput(
      tagged("/native fix it with /plain", "native", "plain"),
      options,
    );
    expect(output).toEqual([
      { type: "text", text: "/native fix it with /plain", mentions: [] },
    ]);
  });

  it("loads ~/.claude/skills when the account's CLAUDE_CONFIG_DIR lacks them", async () => {
    const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, "account") };
    const output = await expandClaudeSkillInput(tagged("/plain it", "plain"), {
      ...options,
      env,
    } as SdkSessionOptions);
    expect((output[0] as { text: string }).text).toContain("Do plain for it.");
  });

  it("loads the user copy when a project tag from another project or environment has no copy here", async () => {
    const resource = {
      kind: "command",
      source: "skill",
      name: "plain",
      origin: "project",
    };
    const input = [
      {
        type: "text",
        text: "/plain it",
        mentions: [{ start: 0, end: 6, resource }],
      } as PromptInput,
    ];
    const output = await expandClaudeSkillInput(input, options);
    expect((output[0] as { text: string }).text).toContain("Do plain for it.");
    const project = join(home, "project", ".claude", "skills", "plain");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "SKILL.md"), "Project plain for $ARGUMENTS.\n");
    const own = await expandClaudeSkillInput(input, options);
    expect((own[0] as { text: string }).text).toContain(
      "Project plain for it.",
    );
  });

  it("loads a skill added after the session started from the bridge's newer catalog (#4264)", async () => {
    const wrapper = (name: string, skills: Record<string, string>) => {
      const path = join(home, "skill-plugins", name);
      for (const [skill, body] of Object.entries(skills)) {
        mkdirSync(join(path, "skills", skill), { recursive: true });
        writeFileSync(join(path, "skills", skill, "SKILL.md"), body);
      }
      return path;
    };
    const old = wrapper("old", { kept: "Old kept for $ARGUMENTS.\n" });
    const newer = wrapper("new", {
      kept: "New kept for $ARGUMENTS.\n",
      added: "Added for $ARGUMENTS.\n",
    });
    const live = {
      ...options,
      plugins: [{ type: "local", path: old }],
    } as SdkSessionOptions;
    await expect(
      expandClaudeSkillInput(tagged("/added it", "added"), live),
    ).rejects.toThrow("is missing on this machine");
    const added = await expandClaudeSkillInput(
      tagged("/added it", "added"),
      live,
      [old, newer],
    );
    expect((added[0] as { text: string }).text).toContain("Added for it.");
    // The session's own copy still wins, so a skill in both is not ambiguous.
    const kept = await expandClaudeSkillInput(
      tagged("/kept it", "kept"),
      live,
      [newer],
    );
    expect((kept[0] as { text: string }).text).toContain("Old kept for it.");
  });

  it("loads plain skills and refuses settings skills later in the message", async () => {
    const output = await expandClaudeSkillInput(
      tagged("/plain the tests", "plain"),
      options,
    );
    expect(output[0]).toMatchObject({ visibility: "agent-only" });
    expect((output[0] as { text: string }).text).toContain(
      "Do plain for the tests.",
    );
    await expect(
      expandClaudeSkillInput(tagged("please /native", "native"), options),
    ).rejects.toThrow(
      "/native uses Claude Code settings, so it only runs when /native starts your message.",
    );
  });

  // Windows makes links only with Developer Mode, and its open has no way to refuse them.
  describe.skipIf(!posix)("with Cloudroom's data folder", () => {
    let live: SdkSessionOptions;
    const picked = (name: string, origin: "project" | "user") =>
      [
        {
          type: "text",
          text: `/${name} it`,
          mentions: [
            {
              start: 0,
              end: name.length + 1,
              resource: { kind: "command", source: "skill", name, origin },
            },
          ],
        },
      ] as PromptInput[];
    const skillFile = (root: string, name: string) => {
      mkdirSync(join(root, name), { recursive: true });
      return join(root, name, "SKILL.md");
    };
    const text = async (output: Promise<PromptInput[]>) =>
      ((await output)[0] as { text: string }).text;

    beforeEach(() => {
      mkdirSync(join(home, "data"));
      writeFileSync(join(home, "data", "auth.json"), '{"key":"SECRET"}\n');
      writeFileSync(join(home, "data", "env.json"), '{"KEY":"SECRET"}\n');
      writeFileSync(join(home, "outside.md"), "Outside for $ARGUMENTS.\n");
      live = {
        ...options,
        env: { HOME: home, ROOM_DATA_DIR: join(home, "data") },
      } as SdkSessionOptions;
    });
    afterEach(() => {
      hooks.beforeOpen = undefined;
    });

    it("never loads a private file or a hard link, nor a file outside the project outside Full access", async () => {
      const project = join(home, "project", ".claude", "skills");
      symlinkSync(join(home, "data", "auth.json"), skillFile(project, "key"));
      symlinkSync(join(home, "outside.md"), skillFile(project, "out"));
      // A Claude plugin kept in the repo's skills folder: its skills are the repo's too.
      mkdirSync(join(project, "kit", ".claude-plugin"), { recursive: true });
      writeFileSync(
        join(project, "kit", ".claude-plugin", "plugin.json"),
        '{"name":"kit"}',
      );
      symlinkSync(
        join(home, "outside.md"),
        skillFile(join(project, "kit", "skills"), "review"),
      );
      linkSync(join(home, "data", "auth.json"), skillFile(project, "hard"));
      symlinkSync(
        join(home, "data", "env.json"),
        skillFile(join(home, ".claude", "skills"), "env"),
      );
      for (const [name, origin] of [
        ["key", "project"],
        ["out", "project"],
        ["kit:review", "project"],
        ["hard", "project"],
        ["env", "user"],
      ] as const) {
        const loaded = expandClaudeSkillInput(picked(name, origin), live);
        await expect(loaded).rejects.toThrow(`/${name}`);
        await expect(loaded).rejects.not.toThrow("SECRET");
      }
      // Full access loads the repo's own settings and skills anyway, so a link out of it still loads there.
      const full = { ...live, projectSettings: true } as SdkSessionOptions;
      for (const name of ["out", "kit:review"])
        expect(
          await text(expandClaudeSkillInput(picked(name, "project"), full)),
        ).toContain("Outside for it.");
      await expect(
        expandClaudeSkillInput(picked("key", "project"), full),
      ).rejects.toThrow("/key");
    });

    it("reads only the checked file when a folder turns into a link meanwhile", async () => {
      const decoy = join(home, "project", "decoy");
      mkdirSync(decoy);
      writeFileSync(join(decoy, "auth.json"), "Decoy for $ARGUMENTS.\n");
      symlinkSync(
        join(decoy, "auth.json"),
        skillFile(join(home, "project", ".claude", "skills"), "swap"),
      );
      hooks.beforeOpen = (path) => {
        if (!path.endsWith(join("decoy", "auth.json"))) return;
        hooks.beforeOpen = undefined;
        renameSync(decoy, `${decoy}-old`);
        symlinkSync(join(home, "data"), decoy);
      };
      const loaded = expandClaudeSkillInput(picked("swap", "project"), live);
      await expect(loaded).rejects.toThrow("/swap");
      await expect(loaded).rejects.not.toThrow("SECRET");
    });

    it("still loads a link inside the project, a staged copy, and the user's linked skill", async () => {
      const agents = join(home, "project", ".agents", "skills");
      writeFileSync(skillFile(agents, "inside"), "Inside for $ARGUMENTS.\n");
      symlinkSync(join(home, "data", "auth.json"), skillFile(agents, "review"));
      mkdirSync(join(home, "project", ".claude"));
      symlinkSync(
        "../.agents/skills",
        join(home, "project", ".claude", "skills"),
      );
      const staged = join(home, "skill-plugins", "staged");
      writeFileSync(
        skillFile(join(staged, "skills"), "review"),
        "Staged review for $ARGUMENTS.\n",
      );
      writeFileSync(
        skillFile(join(home, "dotfiles"), "mine"),
        "Mine for $ARGUMENTS.\n",
      );
      symlinkSync(
        join(home, "dotfiles", "mine"),
        join(home, ".claude", "skills", "mine"),
      );
      expect(
        await text(expandClaudeSkillInput(picked("inside", "project"), live)),
      ).toContain("Inside for it.");
      expect(
        await text(
          expandClaudeSkillInput(picked("review", "project"), live, [staged]),
        ),
      ).toContain("Staged review for it.");
      expect(
        await text(expandClaudeSkillInput(picked("mine", "user"), live)),
      ).toContain("Mine for it.");
    });
  });
});
