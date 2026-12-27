import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function resolvePluginNpmCli(): string {
  const here = fileURLToPath(import.meta.url);
  const execDir = dirname(process.execPath);
  const roots = new Set([
    here,
    here.replace(/app\.asar\.unpacked(?=[\\/])/u, "app.asar"),
    join(execDir, "noop.js"),
    join(execDir, "..", "lib", "noop.js"),
  ]);

  for (const base of roots) {
    try {
      const pkg = createRequire(base).resolve("npm/package.json");
      return join(dirname(pkg), "bin", "npm-cli.js");
    } catch {
      // Try next probe location
    }
  }

  throw new Error(
    `Cannot find npm: ${process.execPath} can't read the npm inside Cloudroom's app.asar and has no npm of its own. Install Node.js with npm, then retry.`,
  );
}
