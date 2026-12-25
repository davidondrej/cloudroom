import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPackageToolResolver,
  type ResolvedPackageTool,
} from "./npm-cli.js";
import {
  createPackageToolRunner,
  packageToolInvocation,
  type PackageToolRunRequest,
} from "./npm-runner.js";

const SKILL_ARGS = [
  "-y",
  "skills@1.5.19",
  "add",
  "vercel-labs/skills",
  "--agent",
  "universal",
  "--skill",
  "find-skills",
  "--copy",
  "--yes",
] as const;

const PLUGIN_ARGS = [
  "install",
  "--prefix",
  "/tmp/plugin",
  "--ignore-scripts",
  "--omit=dev",
  "--omit=optional",
  "--no-audit",
  "--no-fund",
] as const;

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function bundledScript(source: string): Promise<ResolvedPackageTool> {
  const root = await mkdtemp(join(tmpdir(), "room-npm-runner-"));
  tempRoots.push(root);
  const file = join(root, "tool.mjs");
  await writeFile(file, source);
  return { command: process.execPath, argsPrefix: [file], source: "bundled" };
}

function fakeChild(): EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
} {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => true);
  return child;
}

async function waitForExit(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`process ${pid} survived the timeout kill`);
}

describe("package tool runner", () => {
  it("spawns the bundled tool with the registry skill argv unchanged", async () => {
    const resolve = await bundledScript(
      "process.stdout.write(JSON.stringify(process.argv.slice(2)))",
    );
    const run = createPackageToolRunner({ resolve: () => resolve });

    const result = await run({ tool: "npx", args: SKILL_ARGS });

    expect(result).toEqual({
      ok: true,
      stdout: JSON.stringify(SKILL_ARGS),
      stderr: "",
    });
  });

  it("spawns the bundled tool with the plugin npm argv unchanged", async () => {
    const resolve = await bundledScript(
      "process.stdout.write(JSON.stringify(process.argv.slice(2)))",
    );
    const run = createPackageToolRunner({ resolve: () => resolve });

    const result = await run({ tool: "npm", args: PLUGIN_ARGS });

    expect(result.stdout).toBe(JSON.stringify(PLUGIN_ARGS));
  });

  it("builds argv as an array, never a shell string", () => {
    const resolve = createPackageToolResolver({
      probeBundled: () => null,
      platform: "win32",
    });

    const invocation = packageToolInvocation(
      "npx",
      ["-y", "skills@1.5.19"],
      resolve,
    );

    expect(invocation).toEqual({
      command: "npx.cmd",
      args: ["-y", "skills@1.5.19"],
    });
    expect(invocation.command).not.toContain("skills@1.5.19");
    expect(Array.isArray(invocation.args)).toBe(true);
    expect(invocation).not.toHaveProperty("shell");
  });

  it("returns structured output for a successful run", async () => {
    const resolve = await bundledScript(
      "process.stdout.write('out'); process.stderr.write('err')",
    );
    const run = createPackageToolRunner({ resolve: () => resolve });

    await expect(run({ tool: "npm", args: [] })).resolves.toEqual({
      ok: true,
      stdout: "out",
      stderr: "err",
    });
  });

  it("returns failed with captured output for a non-zero exit", async () => {
    const resolve = await bundledScript(
      "process.stdout.write('partial'); process.stderr.write('boom'); process.exit(3)",
    );
    const run = createPackageToolRunner({ resolve: () => resolve });

    await expect(run({ tool: "npm", args: [] })).resolves.toEqual({
      ok: false,
      stdout: "partial",
      stderr: "boom",
      reason: "failed",
    });
  });

  it("caps each stream at maxOutputBytes", async () => {
    const resolve = await bundledScript(
      "process.stdout.write('a'.repeat(100)); process.stderr.write('b'.repeat(100))",
    );
    const run = createPackageToolRunner({ resolve: () => resolve });

    const result = await run({
      tool: "npm",
      args: [],
      maxOutputBytes: 10,
    });

    expect(result.stdout).toBe("a".repeat(10));
    expect(result.stderr).toBe("b".repeat(10));
  });

  it("kills and reports overflow when a hard output cap is exceeded", async () => {
    const resolve = await bundledScript(
      "process.stdout.write('a'.repeat(100)); setInterval(() => {}, 1000)",
    );
    const run = createPackageToolRunner({ resolve: () => resolve });

    const result = await run({
      tool: "npm",
      args: [],
      failOnOutputOverflow: true,
      maxOutputBytes: 10,
    });

    expect(result).toEqual({
      ok: false,
      overflowed: true,
      stdout: "a".repeat(10),
      stderr: "",
      reason: "failed",
    });
  });

  it("scrubs npm script-policy env before spawning", async () => {
    const resolve = await bundledScript(
      "process.stdout.write(JSON.stringify({ keep: process.env.KEEP, allow: process.env.npm_config_allow_scripts ?? null, ignore: process.env.NPM_CONFIG_IGNORE_SCRIPTS ?? null, foreground: process.env.npm_config_foreground_scripts ?? null }))",
    );
    const run = createPackageToolRunner({ resolve: () => resolve });
    const env: NodeJS.ProcessEnv = {
      KEEP: "yes",
      npm_config_allow_scripts: "@acme/plugin",
      NPM_CONFIG_IGNORE_SCRIPTS: "false",
      npm_config_foreground_scripts: "true",
    };

    const result = await run({ tool: "npm", args: [], env });

    expect(JSON.parse(result.stdout)).toEqual({
      keep: "yes",
      allow: null,
      ignore: null,
      foreground: null,
    });
  });

  it("kills the whole child tree when the timeout expires", async () => {
    const resolve = await bundledScript(
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        "writeFileSync(process.argv[2], `${process.pid}\\n${grandchild.pid}\\n`);",
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const run = createPackageToolRunner({ resolve: () => resolve });
    const root = await mkdtemp(join(tmpdir(), "room-npm-timeout-"));
    tempRoots.push(root);
    const pidFile = join(root, "pids.txt");

    const result = await run({
      tool: "npm",
      args: [pidFile],
      timeoutMs: 500,
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("timeout");
    expect(result.stderr).toContain("npm timed out after 500ms");
    const pids = (await readFile(pidFile, "utf8"))
      .trim()
      .split("\n")
      .map(Number);
    expect(pids).toHaveLength(2);
    await Promise.all(pids.map((pid) => waitForExit(pid)));
  });

  it("falls back to PATH and reports missing only when both fail", async () => {
    const commands: string[] = [];
    const spawn = vi.fn((request: { command: string }) => {
      commands.push(request.command);
      const child = fakeChild();
      queueMicrotask(() => {
        child.emit(
          "error",
          Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
        );
      });
      return child as never;
    });
    const run = createPackageToolRunner({
      resolve: () => ({
        command: "cloudroom-missing-bundled-npx",
        argsPrefix: [],
        source: "bundled",
      }),
      platform: "linux",
      spawn: spawn as never,
    });
    const request: PackageToolRunRequest = { tool: "npx", args: ["--version"] };

    const result = await run(request);

    expect(commands).toEqual(["cloudroom-missing-bundled-npx", "npx"]);
    expect(result).toEqual({
      ok: false,
      stdout: "",
      stderr:
        "npm/npx is missing from this install: no bundled npm/npx and none on PATH.",
      reason: "missing",
    });
  });

  it("reports the bundle-specific message when the bundle and PATH are both absent", async () => {
    const spawn = vi.fn(() => {
      const child = fakeChild();
      queueMicrotask(() => {
        child.emit(
          "error",
          Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
        );
      });
      return child as never;
    });
    const resolve = createPackageToolResolver({
      probeBundled: () => null,
      platform: "linux",
    });
    const run = createPackageToolRunner({
      resolve,
      platform: "linux",
      spawn: spawn as never,
    });

    const result = await run({ tool: "npx", args: ["--version"] });

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      ok: false,
      stdout: "",
      stderr:
        "npm/npx is missing from this install: no bundled npm/npx and none on PATH.",
      reason: "missing",
    });
  });

  it("reports missing without a PATH retry when the resolver already chose PATH", async () => {
    const spawn = vi.fn(() => {
      const child = fakeChild();
      queueMicrotask(() => {
        child.emit(
          "error",
          Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
        );
      });
      return child as never;
    });
    const run = createPackageToolRunner({
      resolve: () => ({ command: "npx", argsPrefix: [], source: "path" }),
      platform: "linux",
      spawn: spawn as never,
    });

    const result = await run({ tool: "npx", args: [] });

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(result.reason).toBe("missing");
  });
});
