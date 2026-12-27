import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptInput } from "@cloudroom/plugin-sdk/provider-bridge";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandClaudeSkillInput } from "../skill-input.js";
import type { SdkSessionOptions } from "../sdk-session.js";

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
});
