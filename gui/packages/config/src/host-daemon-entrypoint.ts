import {
  readOptionalEnvVar,
  resolveEnvLoader,
  type EnvLoaderArgs,
} from "./env.js";
import {
  ROOM_BRIDGE_DIR_ENV,
  ROOM_CLI_DIR_ENV,
  ROOM_HOST_ENROLL_KEY_ENV,
  ROOM_HOST_DAEMON_AUTO_UPDATE_ENV,
  ROOM_HOST_ID_ENV,
  ROOM_HOST_NAME_ENV,
} from "./env-vars.js";
import { assignIfDefined } from "./objects.js";

export interface HostDaemonEntrypointConfig {
  ROOM_BRIDGE_DIR?: string;
  ROOM_CLI_DIR?: string;
  ROOM_HOST_ENROLL_KEY?: string;
  ROOM_HOST_DAEMON_AUTO_UPDATE?: boolean;
  ROOM_HOST_ID?: string;
  ROOM_HOST_NAME?: string;
}

type LoadHostDaemonEntrypointConfigArgs = EnvLoaderArgs;

export function loadHostDaemonEntrypointConfig(
  args: LoadHostDaemonEntrypointConfigArgs = {},
): HostDaemonEntrypointConfig {
  const loader = resolveEnvLoader(args);
  const config: HostDaemonEntrypointConfig = {};
  const bridgeDir = readOptionalEnvVar({
    context: loader.context,
    definition: ROOM_BRIDGE_DIR_ENV,
    env: loader.env,
  });
  const cliDir = readOptionalEnvVar({
    context: loader.context,
    definition: ROOM_CLI_DIR_ENV,
    env: loader.env,
  });
  const enrollKey = readOptionalEnvVar({
    context: loader.context,
    definition: ROOM_HOST_ENROLL_KEY_ENV,
    env: loader.env,
  });
  const autoUpdate = readOptionalEnvVar({
    context: loader.context,
    definition: ROOM_HOST_DAEMON_AUTO_UPDATE_ENV,
    env: loader.env,
  });
  const hostId = readOptionalEnvVar({
    context: loader.context,
    definition: ROOM_HOST_ID_ENV,
    env: loader.env,
  });
  const hostName = readOptionalEnvVar({
    context: loader.context,
    definition: ROOM_HOST_NAME_ENV,
    env: loader.env,
  });

  assignIfDefined({
    key: "ROOM_BRIDGE_DIR",
    target: config,
    value: bridgeDir,
  });
  assignIfDefined({
    key: "ROOM_CLI_DIR",
    target: config,
    value: cliDir,
  });
  assignIfDefined({
    key: "ROOM_HOST_DAEMON_AUTO_UPDATE",
    target: config,
    value: autoUpdate,
  });
  assignIfDefined({
    key: "ROOM_HOST_ENROLL_KEY",
    target: config,
    value: enrollKey,
  });
  assignIfDefined({
    key: "ROOM_HOST_ID",
    target: config,
    value: hostId,
  });
  assignIfDefined({
    key: "ROOM_HOST_NAME",
    target: config,
    value: hostName,
  });
  return config;
}
