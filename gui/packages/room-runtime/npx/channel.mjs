// Channel-scoped defaults and bind-host policy for the cloudroom-npx launcher.
//
// This module sits next to launcher.mjs so it resolves relative to the installed
// package (npx cache, global install, or packed tarball), never the current
// working directory. stage-package.mjs copies it into the published package.

import { readFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const STABLE_CHANNEL = "stable";
export const NIGHTLY_CHANNEL = "nightly";

const DEV_VERSION = "0.0.0-dev";

export const CHANNEL_DEFAULTS = Object.freeze({
  [STABLE_CHANNEL]: Object.freeze({
    channel: STABLE_CHANNEL,
    daemonPort: 41887,
    dataDirName: ".cloudroom-npx",
    serverPort: 41886,
  }),
  [NIGHTLY_CHANNEL]: Object.freeze({
    channel: NIGHTLY_CHANNEL,
    daemonPort: 42887,
    dataDirName: ".cloudroom-npx-nightly",
    serverPort: 42886,
  }),
});

const loopbackAddresses = new BlockList();
loopbackAddresses.addSubnet("127.0.0.0", 8, "ipv4");
loopbackAddresses.addAddress("::1", "ipv6");

export function detectChannel(version) {
  return typeof version === "string" && version.includes("-nightly.")
    ? NIGHTLY_CHANNEL
    : STABLE_CHANNEL;
}

function normalizeHost(value) {
  return value.toLowerCase().replace(/^\[(.*)\]$/u, "$1");
}

function isLocalhostHost(normalizedHost) {
  return normalizedHost === "localhost" || normalizedHost === "localhost.";
}

export function isLoopbackBindHost(value) {
  const normalized = normalizeHost(value.trim());
  if (isLocalhostHost(normalized)) return true;
  const family = isIP(normalized);
  if (family === 4) return loopbackAddresses.check(normalized, "ipv4");
  if (family === 6) return loopbackAddresses.check(normalized, "ipv6");
  return false;
}

export function parseLoopbackBindHost(value) {
  const normalized = normalizeHost(value.trim());
  if (isLocalhostHost(normalized)) return "127.0.0.1";
  if (isLoopbackBindHost(normalized)) return normalized;
  throw new Error(
    `Refusing to bind Cloudroom to "${value}": the npx launcher only accepts loopback bind hosts (127.0.0.0/8 or ::1). Remote access is your own workflow; use your own tunnel instead of exposing the app directly. See https://www.npmjs.com/package/cloudroom-npx#loopback-only.`,
  );
}

function readPackageVersion(directory) {
  try {
    const parsed = JSON.parse(
      readFileSync(join(directory, "package.json"), "utf8"),
    );
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the version of the package that contains launcher.mjs, not the cwd. */
export function readLauncherVersion(moduleUrl) {
  let directory = dirname(fileURLToPath(moduleUrl));
  for (let depth = 0; depth < 3; depth += 1) {
    const version = readPackageVersion(directory);
    if (version !== undefined) return version;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return DEV_VERSION;
}

function expandHomeDirectory(rawPath, homeDir) {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new Error("ROOM_DATA_DIR must not be empty");
  }
  if (trimmed === "~") return resolve(homeDir);
  if (trimmed.startsWith("~/")) return resolve(homeDir, trimmed.slice(2));
  return resolve(trimmed);
}

function samePath(left, right) {
  return resolve(left) === resolve(right);
}

function formatDataCollision(config) {
  const other =
    config.channel === STABLE_CHANNEL ? NIGHTLY_CHANNEL : STABLE_CHANNEL;
  return [
    `Refusing to start Cloudroom ${config.channel}: its data folder is the ${other} channel's default data folder.`,
    `  data: ${config.dataDir}`,
    `Stable and nightly must use separate data folders. Set BB_DATA_DIR (or --data-dir) to a different folder for ${config.channel}.`,
  ].join("\n");
}

function formatPortCollision(config, collisions) {
  const other =
    config.channel === STABLE_CHANNEL ? NIGHTLY_CHANNEL : STABLE_CHANNEL;
  const details = collisions.map(
    (collision) =>
      `  ${collision.kind} port ${collision.port} is the ${other} default ${collision.otherKind} port`,
  );
  return [
    `Refusing to start Cloudroom ${config.channel}: its ports collide with the ${other} channel's default ports.`,
    ...details,
    `Stable and nightly must use separate ports so both can run. Set ${collisions
      .map((collision) => `${collision.envName} (or ${collision.flag})`)
      .join(" and ")} to different ports for ${config.channel}.`,
  ].join("\n");
}

function formatLegacyFolderNotice(config, homeDir) {
  return [
    "Cloudroom nightly is using the legacy stable data folder:",
    `  data: ${config.dataDir}`,
    `Nightly now defaults to ${resolve(homeDir, CHANNEL_DEFAULTS[NIGHTLY_CHANNEL].dataDirName)}. No data was copied. To move your data explicitly, stop Cloudroom, move or copy the folder yourself, then start nightly again. Set BB_DATA_DIR to keep using the legacy folder.`,
  ].join("\n");
}

function parsePort(rawPort, fallback, name) {
  if (rawPort === undefined) return fallback;
  const port = Number(rawPort);
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535 ||
    String(port) !== rawPort
  ) {
    throw new Error(`${name} must be a valid TCP port`);
  }
  return port;
}

const VALUE_FLAGS = new Set([
  "--data-dir",
  "--host-daemon-port",
  "--server-bind-host",
  "--server-port",
]);

function readLauncherFlags(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const equalsIndex = argument.indexOf("=");
    const name = equalsIndex === -1 ? argument : argument.slice(0, equalsIndex);
    if (!VALUE_FLAGS.has(name)) continue;
    const value =
      equalsIndex === -1 ? argv[index + 1] : argument.slice(equalsIndex + 1);
    if (equalsIndex === -1) index += 1;
    if (value === undefined || value.startsWith("--")) continue;
    flags[name.slice(2)] = value;
  }
  return flags;
}

/**
 * Finds the command positionally, skipping flag values. `--version` and
 * `--help` win wherever they appear, matching common CLI behavior.
 */
export function readLauncherCommand(argv) {
  if (argv.includes("--version")) return "version";
  if (argv.includes("--help") || argv.includes("-h")) return "help";
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument.startsWith("-")) {
      const equalsIndex = argument.indexOf("=");
      const name =
        equalsIndex === -1 ? argument : argument.slice(0, equalsIndex);
      if (equalsIndex === -1 && VALUE_FLAGS.has(name)) index += 1;
      continue;
    }
    return argument;
  }
  return "start";
}

/**
 * Everything a non-launch command needs: channel and data folder only. It
 * deliberately skips bind-host, port, and cross-channel collision checks.
 */
export function resolveLauncherDataDir(args) {
  const env = args.env ?? {};
  const homeDir = args.homeDir ?? homedir();
  const flags = readLauncherFlags(args.argv ?? []);
  const channel = detectChannel(args.version);
  const defaults = CHANNEL_DEFAULTS[channel];
  const rawDataDir = flags["data-dir"] ?? env.ROOM_DATA_DIR ?? env.BB_DATA_DIR;
  const dataDir =
    rawDataDir === undefined
      ? resolve(homeDir, defaults.dataDirName)
      : expandHomeDirectory(rawDataDir, homeDir);
  const config = {
    channel,
    dataDir,
    notices: [],
  };
  if (
    channel === NIGHTLY_CHANNEL &&
    samePath(
      dataDir,
      resolve(homeDir, CHANNEL_DEFAULTS[STABLE_CHANNEL].dataDirName),
    )
  ) {
    config.notices.push(formatLegacyFolderNotice(config, homeDir));
  }
  return config;
}

export function resolveLauncherConfig(args) {
  const env = args.env ?? {};
  const homeDir = args.homeDir ?? homedir();
  const flags = readLauncherFlags(args.argv ?? []);
  const base = resolveLauncherDataDir(args);
  const channel = base.channel;
  const defaults = CHANNEL_DEFAULTS[channel];
  const otherDefaults =
    CHANNEL_DEFAULTS[
      channel === STABLE_CHANNEL ? NIGHTLY_CHANNEL : STABLE_CHANNEL
    ];
  const dataDir = base.dataDir;
  const serverPort = parsePort(
    flags["server-port"] ?? env.ROOM_SERVER_PORT ?? env.BB_SERVER_PORT,
    defaults.serverPort,
    "ROOM_SERVER_PORT",
  );
  const daemonPort = parsePort(
    flags["host-daemon-port"] ??
      env.ROOM_HOST_DAEMON_PORT ??
      env.BB_HOST_DAEMON_PORT,
    defaults.daemonPort,
    "ROOM_HOST_DAEMON_PORT",
  );
  const bindHost = parseLoopbackBindHost(
    flags["server-bind-host"] ??
      env.ROOM_SERVER_BIND_HOST ??
      env.BB_SERVER_BIND_HOST ??
      "127.0.0.1",
  );

  const config = {
    bindHost,
    channel,
    daemonPort,
    dataDir,
    notices: base.notices,
    serverPort,
  };

  const legacyNightlyFolder =
    channel === NIGHTLY_CHANNEL &&
    samePath(
      dataDir,
      resolve(homeDir, CHANNEL_DEFAULTS[STABLE_CHANNEL].dataDirName),
    );
  if (
    !legacyNightlyFolder &&
    samePath(dataDir, resolve(homeDir, otherDefaults.dataDirName))
  ) {
    throw new Error(formatDataCollision(config));
  }

  const otherPorts = [
    { kind: "server", port: otherDefaults.serverPort },
    { kind: "daemon", port: otherDefaults.daemonPort },
  ];
  const portCollisions = [];
  for (const [kind, port, envName, flag] of [
    ["server", serverPort, "BB_SERVER_PORT", "--server-port"],
    ["daemon", daemonPort, "BB_HOST_DAEMON_PORT", "--host-daemon-port"],
  ]) {
    const otherPort = otherPorts.find((candidate) => candidate.port === port);
    if (otherPort === undefined) continue;
    portCollisions.push({
      envName,
      flag,
      kind,
      otherKind: otherPort.kind,
      port,
    });
  }
  if (portCollisions.length > 0) {
    throw new Error(formatPortCollision(config, portCollisions));
  }

  return config;
}

// Applies resolved defaults without overwriting explicit BB_ or ROOM_ overrides.
// Command-only configs carry just channel and data folder; ports and bind host
// stay untouched so status/url/open/stop never validate them.
export function applyLauncherConfig(env, config) {
  if (
    config.dataDir !== undefined &&
    env.ROOM_DATA_DIR === undefined &&
    env.BB_DATA_DIR === undefined
  ) {
    env.BB_DATA_DIR = config.dataDir;
  }
  if (
    config.serverPort !== undefined &&
    env.ROOM_SERVER_PORT === undefined &&
    env.BB_SERVER_PORT === undefined
  ) {
    env.BB_SERVER_PORT = String(config.serverPort);
  }
  if (
    config.daemonPort !== undefined &&
    env.ROOM_HOST_DAEMON_PORT === undefined &&
    env.BB_HOST_DAEMON_PORT === undefined
  ) {
    env.BB_HOST_DAEMON_PORT = String(config.daemonPort);
  }
  if (config.bindHost !== undefined) {
    env.BB_SERVER_BIND_HOST = config.bindHost;
    env.ROOM_SERVER_BIND_HOST = config.bindHost;
  }
  // npx is a local-trust launcher: browsers use the app directly, with no proof
  // URL or caller cookie. An explicit mode, including the legacy name, wins.
  env.ROOM_CALLER_AUTH ??= env.BB_CALLER_AUTH ?? "local";
}
