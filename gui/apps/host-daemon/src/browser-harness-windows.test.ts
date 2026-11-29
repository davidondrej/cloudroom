import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitShell } from "@cloudroom/process-utils";
import { afterEach, expect, it } from "vitest";
import { installWindowsBrowserHarness } from "./browser-harness-windows.js";

// Windows only (#782): both starters hand the launcher -I, their arguments, their input, and its exit code, from
// cmd.exe and from Git Bash, also when Git's usr/bin/bash.exe runs with no /usr/bin on PATH (#2004).
const windows = process.platform === "win32";
const shell = windows ? await gitShell().catch(() => null) : null;
const python = windows
  ? (spawnSync("where", ["python"], { encoding: "utf8" }).stdout ?? "")
      .split(/\r?\n/)[0]
      ?.trim()
  : "";
const expected = "launcher 1 ['-c', 'x'] print(1)";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { force: true, recursive: true });
});

async function starters(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "browser-harness-windows-"));
  roots.push(root);
  const bin = await installWindowsBrowserHarness(root);
  // Stands in for the real launcher, which would install browser-harness.
  writeFileSync(
    join(bin, "browser-harness.py"),
    'import sys\nprint("launcher", sys.flags.isolated, sys.argv[1:], sys.stdin.read().strip())\nsys.exit(7)\n',
  );
  return bin;
}

// Windows env names ignore case, so drop every PATH spelling before setting one.
function withPath(base: NodeJS.ProcessEnv, path: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(base).filter(([key]) => key.toUpperCase() !== "PATH"),
  );
  return { ...env, PATH: path, ROOM_PYTHON: python };
}

it.runIf(windows && python)(
  "cmd.exe and PowerShell run the launcher through browser-harness.cmd",
  async () => {
    const bin = await starters();
    const run = spawnSync(
      "cmd.exe",
      ["/d", "/c", "browser-harness", "-c", "x"],
      {
        encoding: "utf8",
        env: withPath(process.env, `${bin};${process.env.PATH ?? ""}`),
        input: "print(1)",
      },
    );
    expect(run.stdout).toContain(expected);
    expect(run.status).toBe(7);
  },
);

it.runIf(windows && python && shell)(
  "Git Bash runs the launcher, also with no /usr/bin on PATH",
  async () => {
    const bin = await starters();
    for (const path of [`${bin};${shell?.env.PATH ?? ""}`, bin]) {
      const run = spawnSync(
        shell?.command ?? "",
        ["-c", "browser-harness -c x"],
        {
          encoding: "utf8",
          env: withPath(shell?.env ?? {}, path),
          input: "print(1)",
        },
      );
      expect(run.stdout).toContain(expected);
      expect(run.status).toBe(7);
    }
  },
);
