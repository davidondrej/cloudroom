#!/usr/bin/env node
// Stages, packs, or publishes Cloudroom's plugin SDK as `@cloudroom-dev/plugin-sdk`
// without renaming the internal `@get-bb/plugin-sdk` workspace package across 700+ files.
//
// Usage:
//   node packages/plugin-sdk/scripts/pack-cloudroom-sdk.mjs --pack <out-dir>
//   node packages/plugin-sdk/scripts/pack-cloudroom-sdk.mjs --publish
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CLOUDROOM_SDK_PACKAGE_NAME = "@cloudroom-dev/plugin-sdk";
export const CLOUDROOM_SDK_REGISTRY_URL =
  "https://registry.npmjs.org/@cloudroom-dev%2Fplugin-sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, "..");

export function buildPublishedManifest(sourceManifest) {
  const {
    scripts: _scripts,
    devDependencies: _devDeps,
    ...rest
  } = sourceManifest;
  return {
    ...rest,
    name: CLOUDROOM_SDK_PACKAGE_NAME,
    homepage: "https://github.com/davidondrej/cloudroom#readme",
    bugs: {
      url: "https://github.com/davidondrej/cloudroom/issues",
    },
    repository: {
      type: "git",
      url: "git+https://github.com/davidondrej/cloudroom.git",
      directory: "gui/packages/plugin-sdk",
    },
    publishConfig: {
      access: "public",
    },
  };
}

function rewritePackageReferences(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      rewritePackageReferences(fullPath);
      continue;
    }
    if (!/\.(?:d\.ts|js|mjs|cjs)$/u.test(entry.name)) continue;
    const content = readFileSync(fullPath, "utf8");
    const next = content
      .replaceAll("@cloudroom/plugin-sdk", CLOUDROOM_SDK_PACKAGE_NAME)
      .replaceAll("@get-bb/plugin-sdk", CLOUDROOM_SDK_PACKAGE_NAME);
    if (next === content) continue;
    writeFileSync(fullPath, next);
  }
}

export function stageCloudroomSdkPackage(stageDir, sourceRoot = pkgRoot) {
  mkdirSync(stageDir, { recursive: true });
  const sourceManifest = JSON.parse(
    readFileSync(path.join(sourceRoot, "package.json"), "utf8"),
  );
  const requiredDirs = ["dist", "bundled-types"];
  for (const dir of requiredDirs) {
    const src = path.join(sourceRoot, dir);
    if (!existsSync(src)) {
      throw new Error(
        `missing ${src}; run \`pnpm exec turbo run build build:types --filter=@cloudroom/plugin-sdk\` first`,
      );
    }
    const dest = path.join(stageDir, dir);
    cpSync(src, dest, { recursive: true });
    rewritePackageReferences(dest);
  }
  for (const file of ["NOTICE"]) {
    const src = path.join(sourceRoot, file);
    if (existsSync(src)) cpSync(src, path.join(stageDir, file));
  }
  const readmeSrc = path.join(sourceRoot, "README.md");
  if (existsSync(readmeSrc)) {
    const readme = readFileSync(readmeSrc, "utf8")
      .replaceAll("@cloudroom/plugin-sdk", CLOUDROOM_SDK_PACKAGE_NAME)
      .replaceAll("@get-bb/plugin-sdk", CLOUDROOM_SDK_PACKAGE_NAME);
    writeFileSync(path.join(stageDir, "README.md"), readme);
  }
  const publishedManifest = buildPublishedManifest(sourceManifest);
  writeFileSync(
    path.join(stageDir, "package.json"),
    JSON.stringify(publishedManifest, null, 2) + "\n",
  );
  return publishedManifest;
}

export function packCloudroomSdk(outDir, sourceRoot = pkgRoot) {
  mkdirSync(outDir, { recursive: true });
  const stageDir = mkdtempSync(path.join(tmpdir(), "cloudroom-plugin-sdk-stage-"));
  try {
    const manifest = stageCloudroomSdkPackage(stageDir, sourceRoot);
    const output = execFileSync(
      "npm",
      ["pack", "--ignore-scripts", "--json", "--pack-destination", outDir],
      { cwd: stageDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const [packed] = JSON.parse(output);
    return {
      version: manifest.version,
      filename: packed.filename,
      tarballPath: path.join(outDir, packed.filename),
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

async function isAlreadyPublished(version) {
  const res = await fetch(CLOUDROOM_SDK_REGISTRY_URL, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`npm registry returned HTTP ${res.status}`);
  const meta = await res.json();
  return Boolean(meta?.versions?.[version]);
}

async function main() {
  const args = process.argv.slice(2);
  const stageIndex = args.indexOf("--stage");
  const packIndex = args.indexOf("--pack");
  const shouldPublish = args.includes("--publish");
  const dryRun = args.includes("--dry-run");

  if (stageIndex !== -1) {
    const outDir = path.resolve(args[stageIndex + 1] ?? ".");
    const manifest = stageCloudroomSdkPackage(outDir);
    console.log(JSON.stringify({ name: manifest.name, version: manifest.version, outDir }));
    return;
  }

  if (packIndex !== -1) {
    const outDir = path.resolve(args[packIndex + 1] ?? ".");
    const result = packCloudroomSdk(outDir);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (shouldPublish) {
    const sourceManifest = JSON.parse(
      readFileSync(path.join(pkgRoot, "package.json"), "utf8"),
    );
    const version = sourceManifest.version;
    if (await isAlreadyPublished(version)) {
      console.log(`${CLOUDROOM_SDK_PACKAGE_NAME}@${version} is already published on npm; skipping.`);
      return;
    }
    const stageDir = mkdtempSync(path.join(tmpdir(), "cloudroom-plugin-sdk-publish-"));
    try {
      stageCloudroomSdkPackage(stageDir);
      const npmArgs = ["publish", "--access", "public", "--ignore-scripts"];
      if (dryRun) npmArgs.push("--dry-run");
      execFileSync("npm", npmArgs, { cwd: stageDir, stdio: "inherit" });
      console.log(`${dryRun ? "Dry-run passed for" : "Published"} ${CLOUDROOM_SDK_PACKAGE_NAME}@${version}.`);
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
    return;
  }

  console.error("Usage: node pack-cloudroom-sdk.mjs --pack <dir> | --publish [--dry-run]");
  process.exit(1);
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  await main();
}
