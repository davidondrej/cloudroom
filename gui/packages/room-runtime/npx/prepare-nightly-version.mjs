#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const npxDir = dirname(fileURLToPath(import.meta.url));
const releasePath = join(npxDir, "release.json");
const SEMVER_CORE_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/u;

function fail(message) {
  throw new Error(message);
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--run-id" || arg === "--attempt") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        fail(`${arg} requires a value`);
      }
      options[arg.slice(2)] = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--run-id=")) {
      options["run-id"] = arg.slice("--run-id=".length);
      continue;
    }
    if (arg.startsWith("--attempt=")) {
      options.attempt = arg.slice("--attempt=".length);
      continue;
    }
    fail(`Unknown argument: ${arg}`);
  }
  return options;
}

function normalizePositiveInteger(value, label) {
  if (typeof value !== "string" || !POSITIVE_INTEGER_PATTERN.test(value)) {
    fail(`${label} must be a positive integer, got ${value === undefined ? "nothing" : JSON.stringify(value)}.`);
  }
  return BigInt(value).toString();
}

async function readReleaseVersion() {
  let raw;
  try {
    raw = await readFile(releasePath, "utf8");
  } catch (error) {
    fail(`Could not read ${releasePath}: ${error.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    fail(`Invalid JSON in ${releasePath}: ${error.message}`);
  }

  const version = parsed?.version;
  if (typeof version !== "string" || !SEMVER_CORE_PATTERN.test(version)) {
    fail(`release.json version must be a major.minor.patch semver core, got ${JSON.stringify(version)}.`);
  }
  return version;
}

function deriveNightlyVersion(coreVersion, runId, runAttempt) {
  const match = SEMVER_CORE_PATTERN.exec(coreVersion);
  if (match === null) {
    fail(`Invalid stable version: ${coreVersion}`);
  }
  const [, major, minor, patch] = match;
  return `${major}.${minor}.${BigInt(patch) + 1n}-nightly.${runId}.${runAttempt}`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const runId = normalizePositiveInteger(
    options["run-id"] ?? process.env.GITHUB_RUN_ID,
    "--run-id or GITHUB_RUN_ID",
  );
  const runAttempt = normalizePositiveInteger(
    options.attempt ?? process.env.GITHUB_RUN_ATTEMPT,
    "--attempt or GITHUB_RUN_ATTEMPT",
  );
  const coreVersion = await readReleaseVersion();
  process.stdout.write(`${deriveNightlyVersion(coreVersion, runId, runAttempt)}\n`);
}

main().catch((error) => {
  process.stderr.write(`prepare-nightly-version: ${error.message}\n`);
  process.exitCode = 1;
});
