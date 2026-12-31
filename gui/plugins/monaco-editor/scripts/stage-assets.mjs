import { mkdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, "dist", "monaco");
const esbuild = createRequire(path.join(root, "package.json"))("esbuild");

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const common = {
  absWorkingDir: root,
  bundle: true,
  format: "esm",
  legalComments: "none",
  loader: { ".ttf": "dataurl" },
  minify: true,
  platform: "browser",
  target: "es2022",
};

const [editorResult] = await Promise.all([
  esbuild.build({
    ...common,
    entryPoints: [path.join(root, "monaco-bundle", "editor.js")],
    metafile: true,
    outfile: path.join(outDir, "editor.js"),
  }),
  esbuild.build({
    ...common,
    entryPoints: [path.join(root, "monaco-bundle", "worker.js")],
    outfile: path.join(outDir, "editor.worker.js"),
  }),
]);

const bundledInputs = Object.keys(editorResult.metafile.inputs);
const editorJs = await readFile(path.join(outDir, "editor.js"), "utf8");
const requiredChecks = [
  ["grammars", bundledInputs.some((f) => f.includes("basic-languages") || f.includes("languages/definitions/"))],
  ["contributions", bundledInputs.some((f) => f.includes("editor/contrib/"))],
  ["find-widget", editorJs.includes("find-widget")],
  ["folding", editorJs.includes("foldRecursively")],
  ["word-nav", editorJs.includes("cursorWordLeft")],
  ["line-sort", editorJs.includes("sortLinesAscending")],
];
const failed = requiredChecks.filter(([, ok]) => !ok).map(([name]) => name);
if (failed.length > 0) {
  throw new Error(`Monaco bundle verification failed: missing ${failed.join(", ")}`);
}

const totalBytes = Object.values(editorResult.metafile.outputs).reduce((sum, o) => sum + o.bytes, 0);
console.log(`staged monaco assets in ${outDir} (${(totalBytes / (1024 * 1024)).toFixed(2)} MB)`);
