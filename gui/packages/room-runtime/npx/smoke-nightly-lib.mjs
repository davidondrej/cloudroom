// Pure helpers for smoke-nightly.mjs. Kept separate so the argument parser,
// root guard, ready-block parser, and browser-cache seed can be tested without
// installing a tarball or starting a server.

export const ROOT_OVERRIDE_ENV = "CLOUDROOM_SMOKE_ALLOW_ROOT";

export function parseSmokeArgs(argv) {
  const args = argv.slice(2);
  let artifactsDir = null;
  let keep = false;
  const positionals = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--keep") {
      keep = true;
      continue;
    }
    if (argument === "--artifacts-dir") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--artifacts-dir requires a path");
      }
      artifactsDir = value;
      index += 1;
      continue;
    }
    if (argument.startsWith("--artifacts-dir=")) {
      artifactsDir = argument.slice("--artifacts-dir=".length);
      if (artifactsDir === "") {
        throw new Error("--artifacts-dir requires a path");
      }
      continue;
    }
    if (argument === "--") {
      positionals.push(...args.slice(index + 1));
      break;
    }
    if (argument.startsWith("-")) {
      throw new Error(`Unknown option: ${argument}`);
    }
    positionals.push(argument);
  }
  if (positionals.length !== 1) {
    throw new Error(
      `Expected exactly one tarball.\nUsage: node gui/packages/room-runtime/npx/smoke-nightly.mjs [--keep] [--artifacts-dir <path>] <path-to-cloudroom-npx.tgz>`,
    );
  }
  return {
    artifactsDir,
    keep,
    tarball: positionals[0],
  };
}

export function assertNonRoot({
  env = process.env,
  uid = typeof process.getuid === "function" ? process.getuid() : undefined,
} = {}) {
  if (uid !== 0) return;
  if (env[ROOT_OVERRIDE_ENV] === "1") return;
  throw new Error(
    [
      "The Cloudroom lifecycle smoke must run as a normal user, not root (uid 0).",
      "Create or switch to a non-root account and run the same command there:",
      "  sudo -u <user> -- env HOME=<user-home> node gui/packages/room-runtime/npx/smoke-nightly.mjs <tarball>",
      `For a disposable container only, set ${ROOT_OVERRIDE_ENV}=1 to override.`,
      "That override is test-only and must not be used for release proof; CI release proof runs as a non-root user.",
    ].join("\n"),
  );
}

export function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/gu, "");
}

const READY_FIELDS = [
  "app",
  "daemon",
  "data",
  "db",
  "logs",
  "lock",
  "version",
  "channel",
  "auth mode",
  "launchId",
];

const READY_LINE =
  /^\s+(app|open|daemon|data|db|logs|lock|version|channel|auth mode|launchId)\s+(.+?)\s*$/u;

/** Parses the last "Cloudroom is ready" block in a launcher log. */
export function parseReadyBlock(text) {
  const clean = stripAnsi(text);
  const markerIndex = clean.lastIndexOf("Cloudroom is ready");
  if (markerIndex === -1) return null;
  const afterMarker = clean.slice(markerIndex + "Cloudroom is ready".length);
  const endIndex = afterMarker.indexOf("Press Ctrl+C to stop");
  const block = endIndex === -1 ? afterMarker : afterMarker.slice(0, endIndex);
  const fields = {};
  for (const line of block.split(/\r?\n/u)) {
    const match = READY_LINE.exec(line);
    if (match !== null) fields[match[1]] = match[2];
  }
  return fields;
}

export function requireReadyFields(fields) {
  if (fields === null) {
    throw new Error(
      "Launcher did not print a Cloudroom ready block in its log",
    );
  }
  const missing = READY_FIELDS.filter((field) => fields[field] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `Ready block is missing ready fields: ${missing.join(", ")}`,
    );
  }
  return fields;
}

/**
 * Builds the stale sidebar payload from the server's real bootstrap response,
 * cloning a real thread row so the old client schema accepts it, then adds the
 * "hello" ghost the H1/H38 regression is about.
 */
export function seedStaleSidebarCache(bootstrap, title = "hello") {
  const seeded = structuredClone(bootstrap);
  const project =
    seeded?.personalProject?.threads?.length > 0
      ? seeded.personalProject
      : seeded?.projects?.find((candidate) => candidate?.threads?.length > 0);
  const source = project?.threads?.[0];
  if (project === undefined || source === undefined) {
    throw new Error(
      "Cannot seed the stale sidebar cache: server truth has no thread row to clone",
    );
  }
  const clone = structuredClone(source);
  clone.id = "thr_stale_hello";
  clone.title = title;
  clone.titleFallback = title;
  clone.projectId = project.id;
  project.threads.unshift(clone);
  return seeded;
}
