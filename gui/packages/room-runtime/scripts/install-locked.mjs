// Installs the host package this file ships in, unpacked to <work>/package,
// with `npm install -g` and the arguments given (#5437). npm checks a download
// only against the registry's own hash, and takes install scripts from the
// registry's metadata. So `npm pack` fetches each dependency, its sha512 must
// match package.json#dependencyIntegrity (gui/pnpm-lock.yaml's), and
// package.json then names that file: npm uses nothing the registry says about
// it. The machine installer and the daemon's auto-update run this. It removes
// what it unpacked and fetched when it ends, as the caller may be gone by then.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
// It deletes packageDir, so never a source or installed copy.
if (basename(packageDir) !== "package")
  throw new Error("Not an unpacked tarball");
const workDir = dirname(packageDir);
const callerArgs = process.argv.slice(2);
const manifestPath = join(packageDir, "package.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const locked = Object.entries({
  ...manifest.dependencies,
  ...manifest.optionalDependencies,
});
const files = new Map();
// systemd and Ctrl-C signal the whole process group, npm too: let npm end,
// then clean up.
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"])
  process.on(signal, () => {});
let dependencyDir;
try {
  dependencyDir = mkdtempSync(join(workDir, "dependencies-"));
  // The install's npm config: -g skips a project's .npmrc, and the caller's
  // --prefix picks the global npmrc.
  if (locked.length > 0) {
    execFileSync(
      "npm",
      [
        "pack",
        "-g",
        ...callerArgs,
        "--loglevel=warn",
        "--pack-destination",
        dependencyDir,
      ].concat(locked.map(([name, version]) => `${name}@${version}`)),
      { stdio: ["ignore", "ignore", "inherit"] },
    );
  }
  for (const [name, version] of locked) {
    const file = join(
      dependencyDir,
      `${name.replace(/^@/u, "").replace("/", "-")}-${version}.tgz`,
    );
    const expected = manifest.dependencyIntegrity?.[name];
    const hash = `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`;
    if (hash !== expected) {
      throw new Error(
        `${name}@${version} from the npm registry doesn't match Cloudroom's lock: expected ${expected}, received ${hash}. Check your npm registry or proxy.`,
      );
    }
    files.set(name, `file:${file}`);
  }
  for (const field of ["dependencies", "optionalDependencies"]) {
    for (const name of Object.keys(manifest[field] ?? {}))
      manifest[field][name] = files.get(name);
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const tarball = join(dependencyDir, "locked.tgz");
  execFileSync("tar", ["-czf", tarball, "-C", workDir, "package"], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  // npm 11 and newer match a file: dependency in allowScripts by its path.
  const args = callerArgs.map((arg) => {
    if (!arg.startsWith("--allow-scripts=")) return arg;
    const names = arg.slice("--allow-scripts=".length).split(",");
    const allowed = names.filter((name) => files.has(name));
    return [arg, ...allowed.map((name) => files.get(name))].join(",");
  });
  execFileSync("npm", ["install", "-g", ...args, tarball], {
    stdio: "inherit",
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  for (const dir of [dependencyDir, packageDir])
    if (dir) rmSync(dir, { force: true, recursive: true });
}
