import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CloudThreadUnstarted } from "../../src/services/cloudroom/git.js";
import { SandboxAsleep } from "../../src/services/cloudroom/sandboxes.js";
import { listSandboxSkills } from "../../src/services/skills/workspace-skills.js";
import {
  listHarnessCommands,
  parseCloudMcp,
} from "../../src/services/providers/harness-commands.js";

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

describe("harness commands in a sandbox", () => {
  it("reads Claude's own commands with no turn, minus what Cloudroom owns or hides", async () => {
    const bin = mkdtempSync(join(tmpdir(), "harness-bin-"));
    // Answers `initialize` like the real CLI, then waits for stdin to close.
    const answer = JSON.stringify({
      type: "control_response",
      response: {
        request_id: "cr",
        response: {
          commands: [
            { name: "recap", description: "Recap the session (bundled)", argumentHint: "" },
            { name: "deploy", description: "Ship it (project)", argumentHint: "[env]" },
            { name: "mcp", description: "MCP", argumentHint: "" },
            { name: "color", description: "Prompt color", argumentHint: "" },
            { name: "loop", description: "Run a prompt on a loop", argumentHint: "" },
          ],
        },
      },
    });
    writeFileSync(join(bin, "claude"), `#!/bin/sh\nread -r line\necho '${answer}'\ncat >/dev/null\n`, { mode: 0o755 });
    const run = async (script: string) =>
      (await promisify(execFile)("sh", ["-c", script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "buffer" })).stdout;

    const commands = await listHarnessCommands({ logger: { debug: () => {} } } as never, {
      registration: { pluginId: "provider-claude-code", info: { id: "claude-code" } } as never,
      hostId: "",
      cwd: null,
      cloud: { threadId: "probe", run },
    });

    expect(commands.map((c) => [c.name, c.origin, c.description, c.argumentHint])).toEqual([
      ["recap", "builtin", "Recap the session", null],
      ["deploy", "project", "Ship it", "[env]"],
    ]);
    // MCP status keeps no config: it can hold keys.
    expect(parseCloudMcp("claude-code", JSON.stringify({ response: { response: { mcpServers: [
      { name: "linear", status: "needs-auth", config: { headers: { Authorization: "secret" } } },
    ] } } }))).toEqual([{ name: "linear", status: "needs-auth", toolCount: null, error: null }]);
    rmSync(bin, { recursive: true, force: true });
  });
});
