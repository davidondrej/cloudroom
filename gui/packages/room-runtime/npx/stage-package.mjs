#!/usr/bin/env node
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  cp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const npxDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(npxDir, "..");
const repoRoot = resolve(packageRoot, "..", "..", "..");

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const REQUIRED_FILES = [
  "dist/room-runtime.js",
  "dist/room-cli.js",
  "app/dist/index.html",
  "server/dist/index.js",
  "server/dist/assets/cloudroom-core/cloudroom",
  "host-daemon/dist/daemon-bundle.mjs",
  "host-daemon/dist/room-cli",
  "launcher.mjs",
  "channel.mjs",
];

function fail(message) {
  throw new Error(message);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--version" || arg === "--out") {
      const value = argv[index + 1];
      assert(value !== undefined && !value.startsWith("--"), `${arg} requires a value`);
      options[arg.slice(2)] = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--version=")) {
      options.version = arg.slice("--version=".length);
      continue;
    }
    if (arg.startsWith("--out=")) {
      options.out = arg.slice("--out=".length);
      continue;
    }
    fail(`Unknown argument: ${arg}`);
  }
  return options;
}

async function copyBuildDirectory(from, to) {
  await cp(from, to, {
    recursive: true,
    filter: (source) => !source.split(sep).includes("node_modules"),
  });
}

async function runCoreVersion(corePath) {
  let output;
  try {
    const result = await execFileAsync(corePath, ["--version"], { timeout: 30_000 });
    output = `${result.stdout}${result.stderr}`.trim();
  } catch (error) {
    fail(`Core binary failed to run: ${error.message}`);
  }
  assert(/\d+\.\d+\.\d+/.test(output), `Core binary did not report a version: ${output}`);
  return output;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const version = options.version ?? process.env.PACKAGE_VERSION;
  assert(version !== undefined && version.length > 0, "Pass --version <semver> or set PACKAGE_VERSION");
  assert(SEMVER_PATTERN.test(version), `Invalid semver: ${version}`);
  assert(version !== "0.0.0", "Version 0.0.0 is not publishable");

  const outDir = options.out ? resolve(process.cwd(), options.out) : resolve(packageRoot, "dist-publish");
  assert(outDir !== resolve("/") && outDir !== packageRoot && outDir !== repoRoot, `Refusing to stage into ${outDir}`);

  const sourcePackage = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  assert(
    sourcePackage.dependencies,
    "room-runtime package.json has no dependencies",
  );

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  for (const directory of ["dist", "app", "server", "host-daemon"]) {
    await copyBuildDirectory(join(packageRoot, directory), join(outDir, directory));
  }

  await copyFile(join(npxDir, "launcher.mjs"), join(outDir, "launcher.mjs"));
  await copyFile(join(npxDir, "channel.mjs"), join(outDir, "channel.mjs"));
  await copyFile(join(npxDir, "README.md"), join(outDir, "README.md"));
  await copyFile(join(repoRoot, "LICENSE"), join(outDir, "LICENSE"));
  await copyFile(join(repoRoot, "NOTICE"), join(outDir, "NOTICE"));

  const coreSource = join(repoRoot, "core", "target", "release", "cloudroom");
  const coreTarget = join(outDir, "server", "dist", "assets", "cloudroom-core", "cloudroom");
  await mkdir(dirname(coreTarget), { recursive: true });
  await copyFile(coreSource, coreTarget);
  await chmod(coreTarget, 0o755);

  for (const file of REQUIRED_FILES) {
    await access(join(outDir, file), constants.F_OK).catch(() => {
      fail(`Missing required file in staged package: ${file}`);
    });
  }

  await access(coreTarget, constants.X_OK).catch(() => {
    fail(`Core binary is not executable: ${coreTarget}`);
  });
  const coreVersion = await runCoreVersion(coreTarget);

  const generated = {
    name: "cloudroom-npx",
    version,
    description: "Run Cloudroom locally with one command",
    license: "Apache-2.0",
    type: "module",
    bin: {
      "cloudroom-npx": "launcher.mjs",
      "room-cli": "dist/room-cli.js",
    },
    files: [
      "dist",
      "app",
      "server",
      "host-daemon",
      "launcher.mjs",
      "channel.mjs",
      "README.md",
      "LICENSE",
      "NOTICE",
    ],
    dependencies: sourcePackage.dependencies,
    engines: {
      node: "^22.19.0 || ^24.0.0 || ^26.0.0",
    },
    os: ["linux"],
    cpu: ["x64"],
    publishConfig: {
      access: "public",
    },
    scripts: {
      prepack: "node dist/prune-cli-chunks.mjs",
    },
  };

  const packagePath = join(outDir, "package.json");
  await writeFile(packagePath, `${JSON.stringify(generated, null, 2)}\n`);

  const staged = JSON.parse(await readFile(packagePath, "utf8"));
  assert(staged.name === "cloudroom-npx", `Unexpected package name: ${staged.name}`);
  assert(!("private" in staged), "Staged package must not be private");
  for (const [name, spec] of Object.entries(staged.dependencies)) {
    assert(!String(spec).includes("workspace:"), `Dependency ${name} uses workspace: ${spec}`);
  }
  assert(SEMVER_PATTERN.test(staged.version), `Staged version is not semver: ${staged.version}`);
  assert(staged.version !== "0.0.0", "Staged version must not be 0.0.0");
  assert(staged.bin["cloudroom-npx"] === "launcher.mjs", "bin.cloudroom-npx must be launcher.mjs");
  assert(staged.os.length === 1 && staged.os[0] === "linux", "os must be linux only");
  assert(staged.cpu.length === 1 && staged.cpu[0] === "x64", "cpu must be x64 only");
  await access(coreTarget, constants.X_OK).catch(() => {
    fail("Staged core binary is not executable");
  });

  process.stdout.write(`Staged cloudroom-npx@${staged.version} in ${outDir}\n`);
  process.stdout.write(`Core: ${coreVersion}\n`);
}

main().catch((error) => {
  process.stderr.write(`stage-package: ${error.message}\n`);
  process.exitCode = 1;
});
