import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CloudThreadUnstarted } from "../../src/services/cloudroom/git.js";
import { SandboxAsleep } from "../../src/services/cloudroom/sandboxes.js";
import { listSandboxSkills } from "../../src/services/skills/workspace-skills.js";

const root = (path: string) => ({
  path,
  recursive: false,
  ancestors: false,
  namePrefix: "",
});
const roots = {
  project: [root(".claude/skills")],
  user: [root(".claude/skills"), root(".agents/skills")],
};
const record = (name: string) =>
  Buffer.from(`\x1e0\x1f${name}\x1f---\ndescription: ${name}\n---\n`);

describe("listSandboxSkills", () => {
  const dir = mkdtempSync(join(tmpdir(), "sandbox-skills-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("lists a skill once, from the first root that has it", async () => {
    const skill = (base: string, name: string, description: string) => {
      mkdirSync(join(dir, base, name), { recursive: true });
      writeFileSync(
        join(dir, base, name, "SKILL.md"),
        `---\ndescription: ${description}\n---\n`,
      );
    };
    skill("repo/.claude/skills", "deploy", "Repo");
    skill("home/.claude/skills", "deploy", "Home copy");
    skill("home/.agents/skills", "deploy", "Synced copy");
    skill("home/.agents/skills", "lint", "Lint");
    // The real script, run as the sandbox would: in the checkout, with the agent's home.
    const run = async (script: string) =>
      (
        await promisify(execFile)("bash", ["-c", script], {
          cwd: join(dir, "repo"),
          env: { ...process.env, HOME: join(dir, "home") },
          encoding: "buffer",
        })
      ).stdout;

    const commands = await listSandboxSkills({
      threadId: "dedupe",
      roots,
      run,
    });

    expect(commands.map((c) => [c.name, c.origin, c.description])).toEqual([
      ["deploy", "project", "Repo"],
      ["lint", "user", "Lint"],
    ]);
  });

  it("makes a second '/' during a read wait for it, not answer with none", async () => {
    let answer!: (output: Buffer) => void;
    const run = vi.fn(
      () => new Promise<Buffer>((resolve) => (answer = resolve)),
    );
    const args = { threadId: "overlap", roots, run };

    const first = listSandboxSkills(args);
    const second = listSandboxSkills(args);
    answer(record("deploy"));

    expect((await first).map((c) => c.name)).toEqual(["deploy"]);
    expect((await second).map((c) => c.name)).toEqual(["deploy"]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["asleep", new SandboxAsleep()],
    ["not started", new CloudThreadUnstarted()],
  ])(
    "asks again on the next '/' when the sandbox is %s",
    async (state, error) => {
      const run = vi
        .fn<(script: string) => Promise<Buffer>>()
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce(record("deploy"));
      const args = { threadId: state, roots, run };

      expect(await listSandboxSkills(args)).toEqual([]);
      expect((await listSandboxSkills(args)).map((c) => c.name)).toEqual([
        "deploy",
      ]);
    },
  );
});
