#!/usr/bin/env node
import { homedir } from "node:os";
import {
  applyLauncherConfig,
  detectChannel,
  readLauncherCommand,
  readLauncherVersion,
  resolveLauncherConfig,
  resolveLauncherDataDir,
} from "./channel.mjs";

const HELP = `cloudroom-npx

Usage:
  npx cloudroom-npx [start] [--data-dir <path>] [--server-bind-host <host>] [--server-port <port>] [--host-daemon-port <port>]
  npx cloudroom-npx status [--json] [--data-dir <path>]
  npx cloudroom-npx version
  npx cloudroom-npx url [--data-dir <path>]
  npx cloudroom-npx open [--data-dir <path>]
  npx cloudroom-npx stop [--data-dir <path>]
  npx cloudroom-npx help
`;

const COMMAND_ONLY = new Set(["status", "url", "open", "stop"]);

const argv = process.argv.slice(2);
const env = process.env;
const version = readLauncherVersion(import.meta.url);
const command = readLauncherCommand(argv);

if (command === "version") {
  process.stdout.write(`${version} (${detectChannel(version)})\n`);
} else if (command === "help") {
  process.stdout.write(HELP);
} else {
  let config;
  try {
    config = COMMAND_ONLY.has(command)
      ? resolveLauncherDataDir({
          argv,
          env,
          homeDir: homedir(),
          version,
        })
      : resolveLauncherConfig({
          argv,
          env,
          homeDir: homedir(),
          version,
        });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`cloudroom-npx: ${message}\n`);
    process.exitCode = 1;
  }

  if (config !== undefined) {
    for (const notice of config.notices) process.stderr.write(`${notice}\n`);
    applyLauncherConfig(env, config);
    // Saved env.json values must not bypass the launcher's loopback hard-lock.
    env.ROOM_NPX_LAUNCHER = "1";
    env.BB_TELEMETRY ??= "false";
    // Skip the startup catalog prewarm; catalogs still refresh on demand.
    env.BB_PROVIDER_CATALOG_PREWARM ??= "off";
    // Low-memory npx defaults: serialize provider probes, release idle maintenance
    // bridges promptly, park plugin workers quickly, and default keep-awake off.
    // Set BB_CLOUDROOM_LOW_MEMORY=off to restore the upstream behavior.
    env.BB_CLOUDROOM_LOW_MEMORY ??= "on";

    await import("./dist/room-runtime.js");
  }
}
