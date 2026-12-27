import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { runHostScript } from "./run-script.js";

const dataDir = mkdtempSync(join(tmpdir(), "run-script-data-"));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

// The script runs outside every sandbox, so nothing a sandboxed agent can write may take part: not a module that
// NODE_OPTIONS names (a relative one would load from the folder it starts in), and not a script file in a temp folder.
it("runs the server's script from stdin, in Cloudroom's own temp folder, without NODE_OPTIONS", async () => {
  const project = mkdtempSync(join(tmpdir(), "run-script-project-"));
  const loaded = join(project, "loaded");
  writeFileSync(join(project, "planted.cjs"), `require("fs").writeFileSync(${JSON.stringify(loaded)}, "yes")`);
  const saved = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require ${join(project, "planted.cjs")}`;
  try {
    const { stdout } = await runHostScript(
      {
        type: "host.run_script",
        script: "await Promise.resolve(); console.log(JSON.stringify({ cwd: process.cwd(), options: process.env.NODE_OPTIONS ?? null }))",
        timeoutMs: 30_000,
      },
      { dataDir },
    );
    expect(JSON.parse(stdout)).toEqual({ cwd: join(realpathSync(dataDir), ".cloudroom-tmp"), options: null });
    expect(existsSync(loaded)).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = saved;
    rmSync(project, { recursive: true, force: true });
  }
});
