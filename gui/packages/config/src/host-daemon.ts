import {
  readEnvVarWithDefault,
  readOptionalEnvVar,
  resolveEnvLoader,
  type EnvLoaderArgs,
} from "./env.js";
import {
  loadCommonConfig,
  type CommonConfig,
  type LoadCommonConfigArgs,
} from "./common.js";
import {
  ROOM_APP_URL_ENV,
  ROOM_DEV_APP_PORT_ENV,
  DEFAULT_ROOM_APP_URL,
} from "./env-vars.js";
import { assignIfDefined } from "./objects.js";
import { loadHostDaemonPortValue } from "./ports.js";
import { validateOptionalUrl } from "./public-url.js";
import { validatePortNumber } from "./runtime.js";
import { loadServerUrlValue } from "./server-url.js";

/**
 * "1" only from room-runtime, for the daemon it starts next to its own server:
 * that server shares the daemon's data folder, so it must prove it is this
 * user's Cloudroom before it gets the host key (#4456). A loopback URL alone
 * never means this: SSH tunnels use them too.
 */
export const SERVER_SHARES_DATA_DIR_ENV = "ROOM_SERVER_SHARES_DATA_DIR";

/** Reads SERVER_SHARES_DATA_DIR_ENV, then deletes it in every letter case (Windows reads env names case-blind), so no child inherits it. */
export function takeServerSharesDataDir(env: NodeJS.ProcessEnv): boolean {
  const shares = env[SERVER_SHARES_DATA_DIR_ENV] === "1";
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === SERVER_SHARES_DATA_DIR_ENV) delete env[key];
  }
  return shares;
}

interface HostDaemonConnectionConfig {
  ROOM_APP_URL: string;
  ROOM_DEV_APP_PORT?: number;
  ROOM_HOST_DAEMON_PORT: number;
  ROOM_SERVER_URL: string;
}

interface HostDaemonConfig extends CommonConfig, HostDaemonConnectionConfig {}

interface LoadHostDaemonConnectionConfigArgs extends EnvLoaderArgs {
  hostDaemonPort?: number;
  repoRoot?: string;
  serverUrl?: string;
}

interface LoadHostDaemonConfigArgs
  extends LoadCommonConfigArgs, LoadHostDaemonConnectionConfigArgs {}

interface HostDaemonStartConfig {
  dataDir: string;
  connectionConfig: HostDaemonConnectionConfig;
}

interface LoadHostDaemonStartConfigArgs extends LoadHostDaemonConfigArgs {
  dataDir?: string;
}

function resolveHostDaemonPort(
  args: LoadHostDaemonConnectionConfigArgs,
): number {
  if (args.hostDaemonPort !== undefined) {
    return validatePortNumber({
      name: "ROOM_HOST_DAEMON_PORT",
      value: args.hostDaemonPort,
    });
  }

  return loadHostDaemonPortValue(args);
}

export function loadHostDaemonConnectionConfig(
  args: LoadHostDaemonConnectionConfigArgs = {},
): HostDaemonConnectionConfig {
  const loader = resolveEnvLoader(args);
  const config: HostDaemonConnectionConfig = {
    ROOM_APP_URL: validateOptionalUrl(
      "ROOM_APP_URL",
      readEnvVarWithDefault({
        context: loader.context,
        defaultValue: DEFAULT_ROOM_APP_URL,
        definition: ROOM_APP_URL_ENV,
        env: loader.env,
      }),
    ),
    ROOM_HOST_DAEMON_PORT: resolveHostDaemonPort({
      ...args,
      env: loader.env,
      homeDir: loader.context.homeDir,
      mode: loader.mode,
    }),
    ROOM_SERVER_URL: loadServerUrlValue({
      ...args,
      env: loader.env,
      homeDir: loader.context.homeDir,
      mode: loader.mode,
    }),
  };
  const devAppPort = readOptionalEnvVar({
    context: loader.context,
    definition: ROOM_DEV_APP_PORT_ENV,
    env: loader.env,
  });

  assignIfDefined({
    key: "ROOM_DEV_APP_PORT",
    target: config,
    value: devAppPort,
  });

  return config;
}

export function loadHostDaemonConfig(
  args: LoadHostDaemonConfigArgs = {},
): HostDaemonConfig {
  return {
    ...loadCommonConfig(args),
    ...loadHostDaemonConnectionConfig(args),
  };
}

export function loadHostDaemonStartConfig(
  args: LoadHostDaemonStartConfigArgs,
): HostDaemonStartConfig {
  if (args.dataDir === undefined) {
    const config = loadHostDaemonConfig(args);
    return {
      connectionConfig: config,
      dataDir: config.ROOM_DATA_DIR,
    };
  }

  return {
    connectionConfig: loadHostDaemonConnectionConfig(args),
    dataDir: args.dataDir,
  };
}
