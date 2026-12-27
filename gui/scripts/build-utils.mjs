import {
  chmod,
  cp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";

const NODE_ESM_REQUIRE_BANNER = [
  'import { createRequire as __createRequire } from "node:module";',
  'import { dirname as __pathDirname } from "node:path";',
  'import { fileURLToPath as __fileURLToPath } from "node:url";',
  "const require = __createRequire(import.meta.url);",
  "var __filename = __fileURLToPath(import.meta.url);",
  "var __dirname = __pathDirname(__filename);",
].join("\n");

const NATIVE_EXTERNAL_PACKAGES = [
  "@parcel/watcher",
  "better-sqlite3",
  "bufferutil",
  "fsevents",
  "node-pty",
  "utf-8-validate",
  // jiti loads plugin server entries as TypeScript at runtime and lazily
  // require()s its own transform files (babel.cjs); bundling it breaks that
  // lazy resolution, so it must stay external + a shipped dependency unless a
  // bundle target explicitly uses the bundle-safe `jiti/static` entry point.
  "jiti",
];

export function externalPackagePatterns(packageNames) {
  return packageNames.flatMap((packageName) => [
    packageName,
    `${packageName}/*`,
  ]);
}

export function createNativeExternalPatterns({ bundledPackages = [] } = {}) {
  const bundledPackageSet = new Set(bundledPackages);
  return externalPackagePatterns(
    NATIVE_EXTERNAL_PACKAGES.filter(
      (packageName) => !bundledPackageSet.has(packageName),
    ),
  );
}

async function removeFileAndMap(outfile) {
  await Promise.all([
    rm(outfile, { force: true }),
    rm(`${outfile}.map`, { force: true }),
  ]);
}

export async function copyDirectory({ from, to }) {
  await rm(to, { force: true, recursive: true });
  await cp(from, to, { recursive: true });
}

/**
 * Code-split output for an entry that `import()`s parts of itself lazily.
 *
 * A single-file bundle makes every `import()` target an esbuild lazy wrapper
 * inside the one script: V8 still pre-parses all of it on every start, and
 * the wrappers that do run are parsed a second time when first called, so a
 * command that uses most of the bundle gets slower, not faster. With
 * `splitting`, each lazily imported subtree lands in its own chunk file next
 * to the entry and Node reads and compiles only the chunks a command needs.
 *
 * esbuild's split mode writes `<entryNames>.js` into `outdir`. The entry
 * keeps `outfile`'s directory and name; an extensionless `outfile` (the
 * packaged `bb` executable) is renamed into place by
 * {@link finalizeSplitOutput}, which is safe because chunks are imported by
 * a relative path from the same directory. Chunks go under a sibling
 * directory so packaging can list it next to the entry.
 */
export function splitOutputOptions(outfile) {
  const baseName = path.basename(outfile);
  const entryName = baseName.endsWith(".js") ? baseName.slice(0, -3) : baseName;
  return {
    chunkDir: path.join(path.dirname(outfile), `${entryName}-chunks`),
    esbuild: {
      chunkNames: `${entryName}-chunks/[name]-[hash]`,
      entryNames: entryName,
      outdir: path.dirname(outfile),
      splitting: true,
    },
    /** Where esbuild writes the entry; differs from `outfile` only when extensionless. */
    writtenEntry: path.join(path.dirname(outfile), `${entryName}.js`),
  };
}

export async function finalizeSplitOutput(outfile) {
  const { writtenEntry } = splitOutputOptions(outfile);
  if (writtenEntry !== outfile) {
    await rename(writtenEntry, outfile);
  }
}

/**
 * A quoted relative `./x.js` or `../x.js` specifier. esbuild emits every
 * chunk reference this way, minified or not: `from"./chunk-X.js"`,
 * `import("./chunk-X.js")`, `export{}from"./chunk-X.js"`, `import"./chunk-X.js"`.
 */
const RELATIVE_JS_SPECIFIER = /["'](\.\.?\/[^"']+\.js)["']/g;

/**
 * Delete every file in `chunkDir` that the split bundle rooted at `entry`
 * does not reach through its chunk imports.
 *
 * The build removes the chunk directory before writing a new one, but a
 * turbo cache hit restores `dist/**` over whatever is on disk without
 * clearing it, so build A -> build B -> cache-hit restore of A leaves both
 * generations' content-hashed chunks side by side. The entry only references
 * its own hashes, so the extra files are dead weight, but packaging copies
 * the directory wholesale. room-runtime prunes that copy during its build.
 *
 * Refuses (throws) when the entry reaches no chunk at all. Reachability is a
 * regex over quoted `./x.js` specifiers, so a chunk layout it does not
 * recognise (another extension, say) would otherwise look like every chunk
 * is stale and empty the directory with exit code 0.
 *
 * Returns the paths that were removed.
 */
export async function pruneUnreferencedChunks({ chunkDir, entry }) {
  const resolvedChunkDir = path.resolve(chunkDir);
  const chunkFiles = new Set(
    (await readdir(resolvedChunkDir, { withFileTypes: true }))
      .filter((dirent) => dirent.isFile())
      .map((dirent) => path.join(resolvedChunkDir, dirent.name)),
  );

  const reachable = new Set();
  const queue = [path.resolve(entry)];
  while (queue.length > 0) {
    const file = queue.pop();
    if (reachable.has(file)) {
      continue;
    }
    reachable.add(file);
    const source = await readFile(file, "utf8");
    for (const [, specifier] of source.matchAll(RELATIVE_JS_SPECIFIER)) {
      // Only chunk files are followed; any other quoted `./x.js` literal in
      // the bundle (a scaffold template, say) resolves outside the set.
      const target = path.resolve(path.dirname(file), specifier);
      if (chunkFiles.has(target) && !reachable.has(target)) {
        queue.push(target);
      }
    }
  }

  if (![...chunkFiles].some((chunkFile) => reachable.has(chunkFile))) {
    throw new Error(
      `${path.resolve(entry)} references no chunk in ${resolvedChunkDir}; refusing to prune`,
    );
  }

  const removed = [];
  for (const chunkFile of chunkFiles) {
    // A sourcemap lives or dies with the chunk it describes.
    const owner = chunkFile.endsWith(".map")
      ? chunkFile.slice(0, -".map".length)
      : chunkFile;
    if (reachable.has(owner)) {
      continue;
    }
    await rm(chunkFile);
    removed.push(chunkFile);
  }
  return removed;
}

/**
 * Replaces code units above U+00FF with `\uXXXX` escapes so V8 stores the script
 * source as 1-byte Latin-1 instead of 2-byte UTF-16 (which doubles the source
 * string size in RAM). Works in strings, template literals, and regexes.
 */
function escapeAboveLatin1(source) {
  let out = "";
  let last = 0;
  for (let i = 0; i < source.length; i += 1) {
    const code = source.charCodeAt(i);
    if (code <= 0xff) continue;
    out += source.slice(last, i);
    out += `\\u${code.toString(16).padStart(4, "0")}`;
    last = i + 1;
  }
  return last === 0 ? source : out + source.slice(last);
}

async function rewriteFilesAsLatin1(files) {
  for (const file of files) {
    const source = await readFile(file, "utf8");
    const escaped = escapeAboveLatin1(source);
    if (escaped !== source) {
      await writeFile(file, escaped, "utf8");
    }
  }
}

export async function buildNodeEsmEntry({
  ascii = false,
  cleanDist,
  entryPoint,
  executable = false,
  external = [],
  minify = false,
  outfile,
  packageRoot,
  sourcemap = true,
  splitting = false,
  target = "node22",
}) {
  const split = splitting ? splitOutputOptions(outfile) : null;
  if (cleanDist) {
    await rm(path.join(packageRoot, "dist"), { force: true, recursive: true });
  } else {
    await removeFileAndMap(outfile);
    if (split) {
      // Chunk names carry content hashes, so a rebuild would otherwise leave
      // the previous build's chunks behind.
      await rm(split.chunkDir, { force: true, recursive: true });
    }
  }

  await build({
    banner: {
      js: NODE_ESM_REQUIRE_BANNER,
    },
    bundle: true,
    ...(ascii ? { charset: "ascii" } : {}),
    conditions: ["source"],
    entryPoints: [entryPoint],
    external: [...createNativeExternalPatterns(), ...external],
    format: "esm",
    legalComments: "none",
    ...(minify ? { minifySyntax: true, minifyWhitespace: true } : {}),
    ...(split ? split.esbuild : { outfile }),
    platform: "node",
    sourcemap,
    target,
  });

  if (split) {
    await finalizeSplitOutput(outfile);
  }
  if (ascii) {
    const filesToEscape = [outfile];
    if (split) {
      const chunkEntries = await readdir(split.chunkDir, {
        withFileTypes: true,
      }).catch(() => []);
      for (const entry of chunkEntries) {
        if (entry.isFile() && entry.name.endsWith(".js")) {
          filesToEscape.push(path.join(split.chunkDir, entry.name));
        }
      }
    }
    await rewriteFilesAsLatin1(filesToEscape);
  }
  if (executable) {
    await chmod(outfile, 0o755);
  }
}

const LOCKED_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const unquote = (value) => value.replace(/^'(.*)'$/u, "$1");

/**
 * The whole tree of `dependencies` (exact versions) in pnpm-lock.yaml (v9),
 * flat, each package at its locked version; the ones only optionalDependencies
 * reach (platform binaries) as optionalDependencies. In the package.json of a
 * tarball, they make `npm install -g <tarball>` resolve no version itself: npm
 * ignores an npm-shrinkwrap.json there (#5437). `integrity` holds each one's
 * sha512 from the lock. Throws on what a flat list of registry versions can't
 * express.
 */
export async function pnpmLockedTree({ dependencies, workspaceRoot }) {
  const lock = await readFile(
    path.join(workspaceRoot, "pnpm-lock.yaml"),
    "utf8",
  );
  const start = lock.indexOf("\nsnapshots:\n");
  const packagesStart = lock.indexOf("\npackages:\n");
  if (
    !lock.startsWith("lockfileVersion: '9.0'\n") ||
    start === -1 ||
    packagesStart === -1
  ) {
    throw new Error(
      "pnpm-lock.yaml: expected lockfileVersion 9.0 with packages and snapshots",
    );
  }
  // `  name@version:`, then `    resolution: {integrity: sha512-…}`.
  const hashes = new Map();
  let key;
  for (const line of lock.slice(packagesStart, start).split("\n")) {
    let match;
    if ((match = /^ {2}(\S.*?):$/u.exec(line))) key = unquote(match[1]);
    else if (
      (match = /^ {4}resolution: \{integrity: (sha512-[\w+/]+=*)\}$/u.exec(
        line,
      ))
    )
      hashes.set(key, match[1]);
  }
  // `  name@version:`, then `    dependencies:` and `      name: version` lines.
  const snapshots = new Map();
  let snapshot;
  let list;
  for (const line of lock.slice(start + "\nsnapshots:\n".length).split("\n")) {
    if (/^\S/u.test(line)) break;
    let match;
    if ((match = /^ {2}(\S.*?):(?: \{\})?$/u.exec(line)))
      snapshots.set(unquote(match[1]), (snapshot = {}));
    else if ((match = /^ {4}(\w+):$/u.exec(line)))
      list = snapshot[match[1]] = {};
    else if ((match = /^ {6}(\S+): (\S+)$/u.exec(line)))
      list[unquote(match[1])] = unquote(match[2]);
  }
  const required = new Map();
  const optional = new Map();
  const integrity = new Map();
  const visit = (name, version, into) => {
    const locked = required.get(name) ?? optional.get(name);
    if (locked !== undefined && locked !== version) {
      throw new Error(
        `pnpm-lock.yaml locks ${name} at ${locked} and ${version}; a flat list holds one`,
      );
    }
    if (required.has(name) || into.has(name)) return;
    const entry = snapshots.get(`${name}@${version}`);
    if (!LOCKED_VERSION.test(version) || entry === undefined) {
      throw new Error(
        `pnpm-lock.yaml has no registry package ${name}@${version}`,
      );
    }
    const hash = hashes.get(`${name}@${version}`);
    if (hash === undefined) {
      throw new Error(`pnpm-lock.yaml has no sha512 for ${name}@${version}`);
    }
    into.set(name, version);
    integrity.set(name, hash);
    for (const [dep, depVersion] of Object.entries(entry.dependencies ?? {}))
      visit(dep, depVersion, into);
    for (const [dep, depVersion] of Object.entries(
      entry.optionalDependencies ?? {},
    ))
      visit(dep, depVersion, optional);
  };
  for (const [name, version] of Object.entries(dependencies))
    visit(name, version, required);
  for (const name of required.keys()) optional.delete(name);
  const sorted = (map) =>
    Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : 1)));
  return {
    dependencies: sorted(required),
    optionalDependencies: sorted(optional),
    integrity: sorted(integrity),
  };
}

/**
 * The dependencies of room-runtime.tgz, the package an enrolled machine
 * installs: the locked tree of the native add-ons its host daemon loads
 * (host-artifact.ts in the server lists the same three).
 */
export async function roomRuntimeHostDependencies(packageRoot) {
  const { dependencies = {} } = JSON.parse(
    await readFile(path.join(packageRoot, "package.json"), "utf8"),
  );
  const direct = {};
  for (const name of ["@parcel/watcher", "fs-native-extensions", "node-pty"]) {
    if (typeof dependencies[name] !== "string")
      throw new Error(`Missing Cloudroom host dependency ${name}`);
    direct[name] = dependencies[name];
  }
  return pnpmLockedTree({
    dependencies: direct,
    workspaceRoot: path.resolve(packageRoot, "..", ".."),
  });
}
