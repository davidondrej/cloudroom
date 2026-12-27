// Introspects host-provided plugin runtime modules and emits
// src/generated/runtime-export-manifest.generated.ts.
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { RUNTIME_SHIM_NPM_SPECIFIERS } from "../src/runtime-shims.mjs";

if (typeof globalThis.navigator === "undefined") {
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "node" },
  });
}

const here = path.dirname(fileURLToPath(import.meta.url));
const guiRoot = path.resolve(here, "..", "..", "..");
const appReq = createRequire(path.join(guiRoot, "apps", "app", "package.json"));
const VALID_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const WORKSPACE_SLOTS = {
  "@cloudroom/plugin-sdk/app": path.join(
    guiRoot,
    "packages",
    "plugin-sdk",
    "src",
    "app.ts",
  ),
  "@radix-ui/react-alert-dialog": path.join(
    guiRoot,
    "packages",
    "shared-ui",
    "src",
    "lib",
    "alert-dialog-primitive.tsx",
  ),
  "@radix-ui/react-tooltip": path.join(
    guiRoot,
    "packages",
    "shared-ui",
    "src",
    "lib",
    "tooltip-primitive.tsx",
  ),
  "class-variance-authority": path.join(
    guiRoot,
    "packages",
    "shared-ui",
    "src",
    "lib",
    "cva.ts",
  ),
  clsx: path.join(guiRoot, "packages", "shared-ui", "src", "lib", "clsx.ts"),
  sonner: path.join(
    guiRoot,
    "packages",
    "shared-ui",
    "src",
    "lib",
    "sonner.tsx",
  ),
  "tailwind-merge": path.join(
    guiRoot,
    "packages",
    "shared-ui",
    "src",
    "lib",
    "tailwind-merge.ts",
  ),
  vaul: path.join(guiRoot, "packages", "shared-ui", "src", "lib", "vaul.tsx"),
  "@cloudroom/shared-ui/question-form-host": path.join(
    guiRoot,
    "packages",
    "shared-ui",
    "src",
    "components",
    "ui",
    "question-form-host.tsx",
  ),
  "@cloudroom/shared-ui/icon": path.join(
    guiRoot,
    "packages",
    "shared-ui",
    "src",
    "components",
    "ui",
    "icon.tsx",
  ),
  "@cloudroom/shared-ui/browser-dimming": path.join(
    guiRoot,
    "packages",
    "shared-ui",
    "src",
    "hooks",
    "useBrowserDimmingModal.ts",
  ),
};

async function importNpmModule(specifier) {
  try {
    return appReq(specifier);
  } catch {
    const segs = specifier.split("/");
    const pkgName = specifier.startsWith("@")
      ? `${segs[0]}/${segs[1]}`
      : segs[0];
    const subpath = `.${specifier.slice(pkgName.length)}`;
    const pkgDir = path.join(guiRoot, "apps", "app", "node_modules", pkgName);
    const pkg = JSON.parse(
      await readFile(path.join(pkgDir, "package.json"), "utf8"),
    );
    const exp = pkg.exports?.[subpath];
    const target =
      typeof exp === "string" ? exp : (exp?.import ?? exp?.default);
    if (typeof target !== "string")
      throw new Error(`cannot resolve ${specifier} from ${pkgDir}`);
    return import(pathToFileURL(path.join(pkgDir, target)).href);
  }
}

async function npmExports(specifier) {
  const mod = await importNpmModule(specifier);
  return Object.keys(mod)
    .filter(
      (k) => VALID_IDENT.test(k) && k !== "default" && !k.startsWith("__"),
    )
    .sort();
}

async function tsSourceExports(entryPath) {
  const res = await build({
    entryPoints: [entryPath],
    bundle: false,
    format: "esm",
    logLevel: "silent",
    metafile: true,
    platform: "neutral",
    write: false,
  });
  const out = Object.values(res.metafile.outputs).find(
    (o) => o.entryPoint !== undefined,
  );
  if (!out) throw new Error(`esbuild did not report exports for ${entryPath}`);
  return out.exports
    .filter((k) => VALID_IDENT.test(k) && k !== "default")
    .sort();
}

const manifest = {};
manifest["@cloudroom/plugin-sdk/app"] = await tsSourceExports(
  WORKSPACE_SLOTS["@cloudroom/plugin-sdk/app"],
);
for (const spec of RUNTIME_SHIM_NPM_SPECIFIERS) {
  manifest[spec] = await npmExports(spec);
}
for (const [spec, filePath] of Object.entries(WORKSPACE_SLOTS)) {
  if (spec === "@cloudroom/plugin-sdk/app") continue;
  manifest[spec] = await tsSourceExports(filePath);
}

const reactVersion = appReq("react/package.json").version;
const body = [
  "// GENERATED FILE — do not edit by hand.",
  `// Derived from SDK metadata and host runtime packages (react@${reactVersion}).`,
  "",
  `export const RUNTIME_EXPORT_MANIFEST: Record<string, readonly string[]> = ${JSON.stringify(manifest, null, 2)};`,
  "",
].join("\n");

const outFlag = process.argv.indexOf("--out");
const outPath =
  outFlag === -1
    ? path.join(
        here,
        "..",
        "src",
        "generated",
        "runtime-export-manifest.generated.ts",
      )
    : path.resolve(process.argv[outFlag + 1]);

await mkdir(path.dirname(outPath), { recursive: true });
const stage = `${outPath}.${process.pid}.tmp`;
try {
  await writeFile(stage, body);
  await rename(stage, outPath);
} finally {
  await rm(stage, { force: true });
}
console.log(`wrote ${outPath} (react@${reactVersion})`);
