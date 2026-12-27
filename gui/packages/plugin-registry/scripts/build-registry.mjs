// Generates shadcn registry items under r/ from packages/shared-ui/src.
// Usage: node packages/plugin-registry/scripts/build-registry.mjs [--check]
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const sharedSrc = path.resolve(pkgRoot, "..", "shared-ui", "src");
const outDir = path.join(pkgRoot, "r");
const RUNTIME_EXTERNALS = new Set(["react", "react-dom"]);
// Host-implemented modules that plugins receive through globalThis.__roomPluginRuntime
// rather than vendoring inline. Keep emitted registry items importing the shimmed package
// specifier so older and newer Cloudroom hosts share the single runtime slot.
const HOST_SHIMMED_LOCAL_MODULES = {
  "lib/clsx.ts": "clsx",
  "lib/tailwind-merge.ts": "tailwind-merge",
  "lib/tooltip-primitive.tsx": "@radix-ui/react-tooltip",
};
const IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)[^;]*?from\s+["']([^"']+)["']|(?:^|\n)\s*import\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

function rewriteImportSpecifier(source, fromSpec, toSpec) {
  const escaped = fromSpec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `((?:from\\s+|import\\s+|import\\(\\s*))(["'])${escaped}\\2`,
    "g",
  );
  return source.replace(re, `$1$2${toSpec}$2`);
}

const kebabItemName = (rel) =>
  path
    .basename(rel)
    .replace(/\.(tsx?|jsx?)$/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase();

const packageRootOf = (spec) => {
  const segs = spec.split("/");
  return spec.startsWith("@") ? `${segs[0]}/${segs[1]}` : segs[0];
};

function resolveInternal(spec, fromRel) {
  let raw;
  if (spec.startsWith("@/")) {
    raw = spec.slice(2);
  } else if (spec.startsWith(".")) {
    raw = path.posix.normalize(
      path.posix.join(path.posix.dirname(fromRel), spec),
    );
  } else {
    return null;
  }
  const stem = raw.replace(/\.js$/, "");
  for (const probe of [
    `${stem}.ts`,
    `${stem}.tsx`,
    stem,
    `${stem}/index.ts`,
    `${stem}/index.tsx`,
  ]) {
    if (existsSync(path.join(sharedSrc, probe))) return probe;
  }
  throw new Error(
    `cannot resolve import "${spec}" from ${fromRel} — registry items must stay within packages/shared-ui/src`,
  );
}

function targetMeta(rel) {
  const file = path.basename(rel);
  if (rel.startsWith("components/ui/hooks/"))
    return { type: "registry:hook", target: `components/ui/hooks/${file}` };
  if (rel.startsWith("components/ui/"))
    return { type: "registry:ui", target: `components/ui/${file}` };
  if (rel.startsWith("lib/"))
    return { type: "registry:lib", target: `lib/${file}` };
  if (rel.startsWith("hooks/"))
    return { type: "registry:hook", target: `hooks/${file}` };
  throw new Error(`no registry mapping for ${rel}`);
}

function collectSpecifiers(source) {
  const out = [];
  for (const m of source.matchAll(IMPORT_RE)) {
    const hit = m[1] ?? m[2] ?? m[3];
    if (hit) out.push(hit);
  }
  return out;
}

const { uiItems } = JSON.parse(
  await readFile(path.join(pkgRoot, "registry.json"), "utf8"),
);
const pending = [];
for (const name of uiItems) {
  const rel = `components/ui/${name}.tsx`;
  if (!existsSync(path.join(sharedSrc, rel))) {
    throw new Error(
      `uiItem "${name}" has no source at packages/shared-ui/src/${rel}`,
    );
  }
  pending.push(rel);
}

const byName = new Map();
const graph = new Map();
while (pending.length > 0) {
  const rel = pending.pop();
  if (graph.has(rel)) continue;

  const itemName = kebabItemName(rel);
  const clash = byName.get(itemName);
  if (clash && clash !== rel) {
    throw new Error(
      `item name collision: "${itemName}" from both ${clash} and ${rel}`,
    );
  }
  byName.set(itemName, rel);

  let content = await readFile(path.join(sharedSrc, rel), "utf8");
  const deps = new Set();
  const regDeps = new Set();
  for (const spec of collectSpecifiers(content)) {
    const local = resolveInternal(spec, rel);
    if (local === null) {
      const pkg = packageRootOf(spec);
      if (!RUNTIME_EXTERNALS.has(pkg)) deps.add(pkg);
    } else if (local !== rel) {
      const shimmedSpec = HOST_SHIMMED_LOCAL_MODULES[local];
      if (shimmedSpec !== undefined) {
        content = rewriteImportSpecifier(content, spec, shimmedSpec);
        deps.add(packageRootOf(shimmedSpec));
      } else {
        regDeps.add(kebabItemName(local));
        pending.push(local);
      }
    }
  }
  graph.set(rel, { content, deps, regDeps });
}

const emitted = new Map();
const indexRows = [];
for (const [name, rel] of [...byName.entries()].sort()) {
  const { content, deps, regDeps } = graph.get(rel);
  const { type, target } = targetMeta(rel);
  const payload = {
    $schema: "https://ui.shadcn.com/schema/registry-item.json",
    name,
    type,
    title: name,
    description: `BB ${type.replace("registry:", "")} "${name}" — vendored from the BB app's own source (version-matched to this BB release).`,
    ...(deps.size > 0 ? { dependencies: [...deps].sort() } : {}),
    ...(regDeps.size > 0
      ? { registryDependencies: [...regDeps].sort().map((d) => `@bb/${d}`) }
      : {}),
    files: [{ path: `registry/${target}`, content, type, target }],
  };
  emitted.set(`${name}.json`, `${JSON.stringify(payload, null, 2)}\n`);
  indexRows.push({ name, type });
}

emitted.set(
  "index.json",
  `${JSON.stringify(
    {
      $comment:
        "BB plugin component registry index. Install via: npx shadcn add @bb/<name> (see the plugin-authoring skill).",
      items: indexRows.sort((a, b) => a.name.localeCompare(b.name)),
    },
    null,
    2,
  )}\n`,
);

const existing = existsSync(outDir) ? await readdir(outDir) : [];
const diffs = [];
for (const f of existing) {
  if (!emitted.has(f)) diffs.push(`extra file r/${f}`);
}
for (const [f, expected] of emitted) {
  const p = path.join(outDir, f);
  const current = existsSync(p) ? await readFile(p, "utf8") : null;
  if (current !== expected)
    diffs.push(current === null ? `missing r/${f}` : `changed r/${f}`);
}

if (process.argv.includes("--check")) {
  if (diffs.length > 0) {
    const preview =
      diffs.slice(0, 5).join(", ") + (diffs.length > 5 ? ", …" : "");
    console.error(
      `plugin registry is stale (${preview}). Run: node packages/plugin-registry/scripts/build-registry.mjs`,
    );
    process.exit(1);
  }
  console.log(`plugin registry up to date (${byName.size} items)`);
} else if (diffs.length > 0) {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  for (const [f, content] of emitted) {
    await writeFile(path.join(outDir, f), content);
  }
  console.log(`wrote ${emitted.size} files to r/ (${byName.size} items)`);
} else {
  console.log(`plugin registry up to date (${byName.size} items)`);
}
