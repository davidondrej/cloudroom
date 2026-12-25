import type { FeatureFlags } from "@cloudroom/domain";
import type { AppSurface } from "./app-surface.js";
import {
  loadCommonConfig,
  type CommonConfig,
  type LoadCommonConfigArgs,
} from "./common.js";
import { loadDatabaseConfig, type DatabaseConfig } from "./database.js";
import { loadDevAppConfig } from "./dev-app.js";
import {
  readEnvVarWithDefault,
  readOptionalEnvVar,
  resolveEnvLoader,
} from "./env.js";
import {
  DEFAULT_CALLER_AUTH_MODE,
  type CallerAuthMode,
} from "./caller-proof.js";
import {
  CLOUDROOM_TELEMETRY_ENV,
  DO_NOT_TRACK_ENV,
  ROOM_APP_URL_ENV,
  ROOM_APP_SURFACE_ENV,
  ROOM_APP_VERSION_ENV,
  ROOM_CALLER_AUTH_ENV,
  ROOM_EXTERNAL_URL_ENV,
  ROOM_INHERITED_SKILLS_ROOTS_ENV,
  ROOM_INFERENCE_FALLBACK_ENV,
  ROOM_INFERENCE_ENV,
  ROOM_MARKETPLACE_URL_ENV,
  ROOM_PROVIDER_CATALOG_PREWARM_ENV,
  ROOM_SERVER_BIND_HOST_ENV,
  ROOM_SERVER_LAUNCH_ID_ENV,
  ROOM_TELEMETRY_ENV,
  ROOM_TRANSCRIPTION_ENV,
  DEFAULT_ROOM_APP_URL,
  DEFAULT_ROOM_APP_SURFACE,
  DEFAULT_ROOM_APP_VERSION,
  DEFAULT_ROOM_EXTERNAL_URL,
  DEFAULT_ROOM_INFERENCE_FALLBACK,
  DEFAULT_ROOM_INFERENCE,
  DEFAULT_ROOM_MARKETPLACE_URL,
  DEFAULT_ROOM_PROVIDER_CATALOG_PREWARM,
  DEFAULT_ROOM_SERVER_BIND_HOST,
  DEFAULT_ROOM_TELEMETRY,
  DEFAULT_ROOM_TRANSCRIPTION,
  DEFAULT_OPENAI_API_KEY,
  OPENAI_API_KEY_ENV,
  parseCallerAuthMode,
  parseServerBindHost,
  type ServerBindHost,
} from "./env-vars.js";
import { loadFeatureFlags } from "./feature-flags.js";
import { assignIfDefined } from "./objects.js";
import { loadHostDaemonPortValue } from "./ports.js";
import { loadServerPortConfig, type ServerPortConfig } from "./server-port.js";

export interface ServerConfig
  extends CommonConfig, DatabaseConfig, ServerPortConfig {
  ROOM_APP_URL: string;
  ROOM_APP_SURFACE: AppSurface;
  ROOM_APP_VERSION: string;
  ROOM_CALLER_AUTH: CallerAuthMode;
  ROOM_DEV_APP_PORT?: number;
  ROOM_EXTERNAL_URL: string;
  ROOM_HOST_DAEMON_PORT: number;
  ROOM_INHERITED_SKILLS_ROOTS: string[];
  ROOM_INFERENCE: string;
  ROOM_INFERENCE_FALLBACK: string;
  ROOM_MARKETPLACE_URL: string;
  ROOM_PROVIDER_CATALOG_PREWARM: boolean;
  ROOM_SERVER_BIND_HOST: ServerBindHost;
  ROOM_SERVER_LAUNCH_ID?: string;
  ROOM_TELEMETRY: boolean;
  ROOM_TRANSCRIPTION: string;
  OPENAI_API_KEY: string;
  featureFlags: FeatureFlags;
}

type LoadServerConfigArgs = LoadCommonConfigArgs;

export { parseServerBindHost, parseCallerAuthMode };
export type { ServerBindHost };

export function loadServerConfig(
  args: LoadServerConfigArgs = {},
): ServerConfig {
  const loader = resolveEnvLoader(args);
  const commonConfig = loadCommonConfig({
    env: loader.env,
    homeDir: loader.context.homeDir,
    mode: loader.mode,
    repoRoot: args.repoRoot,
  });
  const databaseConfig = loadDatabaseConfig({
    commonConfig,
    env: loader.env,
    homeDir: loader.context.homeDir,
    mode: loader.mode,
    repoRoot: args.repoRoot,
  });
  const serverPortConfig = loadServerPortConfig({
    env: loader.env,
    homeDir: loader.context.homeDir,
    mode: loader.mode,
    repoRoot: args.repoRoot,
  });
  const devAppConfig = loadDevAppConfig({
    env: loader.env,
    homeDir: loader.context.homeDir,
    mode: loader.mode,
  });
  const config: ServerConfig = {
    ...commonConfig,
    ...databaseConfig,
    ...serverPortConfig,
    ROOM_APP_URL: readEnvVarWithDefault({
      context: loader.context,
      defaultValue: DEFAULT_ROOM_APP_URL,
      definition: ROOM_APP_URL_ENV,
      env: loader.env,
    }),
    ROOM_APP_SURFACE: readEnvVarWithDefault({
      context: loader.context,
      defaultValue: DEFAULT_ROOM_APP_SURFACE,
      definition: ROOM_APP_SURFACE_ENV,
      env: loader.env,
    }),
    ROOM_APP_VERSION: readEnvVarWithDefault({
      context: loader.context,
      defaultValue: DEFAULT_ROOM_APP_VERSION,
      definition: ROOM_APP_VERSION_ENV,
      env: loader.env,
    }),
    ROOM_CALLER_AUTH: readEnvVarWithDefault({
      context: loader.context,
      defaultValue: DEFAULT_CALLER_AUTH_MODE,
      definition: ROOM_CALLER_AUTH_ENV,
      env: loader.env,
    }),
    ROOM_EXTERNAL_URL: readEnvVarWithDefault({
      context: loader.context,
      defaultValue: DEFAULT_ROOM_EXTERNAL_URL,
      definition: ROOM_EXTERNAL_URL_ENV,
      env: loader.env,
    }),
    ROOM_HOST_DAEMON_PORT: loadHostDaemonPortValue({
      env: loader.env,
      homeDir: loader.context.homeDir,
      mode: loader.mode,
      repoRoot: args.repoRoot,
    }),
    ROOM_INHERITED_SKILLS_ROOTS: readEnvVarWithDefault({
      context: loader.context,
      defaultValue: [],
      definition: ROOM_INHERITED_SKILLS_ROOTS_ENV,
      env: loader.env,
    }),
    ROOM_INFERENCE: readEnvVarWithDefault({
      context: loader.context,
      defaultValue: DEFAULT_ROOM_INFERENCE,
      definition: ROOM_INFERENCE_ENV,
      env: loader.env,
    }),
    ROOM_INFERENCE_FALLBACK: readEnvVarWithDefault({
      context: loader.context,
      defaultValue: DEFAULT_ROOM_INFERENCE_FALLBACK,
      definition: ROOM_INFERENCE_FALLBACK_ENV,
      env: loader.env,
    }),
    ROOM_MARKETPLACE_URL: readEnvVarWithDefault({
      context: loader.context,
      defaultValue: DEFAULT_ROOM_MARKETPLACE_URL,
      definition: ROOM_MARKETPLACE_URL_ENV,
      env: loader.env,
    }),
    ROOM_PROVIDER_CATALOG_PREWARM: readEnvVarWithDefault({
      context: loader.context,
      defaultValue: DEFAULT_ROOM_PROVIDER_CATALOG_PREWARM,
      definition: ROOM_PROVIDER_CATALOG_PREWARM_ENV,
      env: loader.env,
    }),
    ROOM_SERVER_BIND_HOST: readEnvVarWithDefault({
      context: loader.context,
      defaultValue: DEFAULT_ROOM_SERVER_BIND_HOST,
      definition: ROOM_SERVER_BIND_HOST_ENV,
      env: loader.env,
    }),
    ROOM_TELEMETRY:
      readEnvVarWithDefault({
        context: loader.context,
        defaultValue: DEFAULT_ROOM_TELEMETRY,
        definition: ROOM_TELEMETRY_ENV,
        env: loader.env,
      }) &&
      readEnvVarWithDefault({
        context: loader.context,
        defaultValue: DEFAULT_ROOM_TELEMETRY,
        definition: CLOUDROOM_TELEMETRY_ENV,
        env: loader.env,
      }) &&
      !readEnvVarWithDefault({
        context: loader.context,
        defaultValue: false,
        definition: DO_NOT_TRACK_ENV,
        env: loader.env,
      }),
    ROOM_TRANSCRIPTION: readEnvVarWithDefault({
      context: loader.context,
      defaultValue: DEFAULT_ROOM_TRANSCRIPTION,
      definition: ROOM_TRANSCRIPTION_ENV,
      env: loader.env,
    }),
    OPENAI_API_KEY: readEnvVarWithDefault({
      context: loader.context,
      defaultValue: DEFAULT_OPENAI_API_KEY,
      definition: OPENAI_API_KEY_ENV,
      env: loader.env,
    }),
    featureFlags: loadFeatureFlags({
      env: loader.env,
      homeDir: loader.context.homeDir,
      mode: loader.mode,
    }),
  };

  assignIfDefined({
    key: "ROOM_DEV_APP_PORT",
    target: config,
    value: devAppConfig.ROOM_DEV_APP_PORT,
  });
  assignIfDefined({
    key: "ROOM_SERVER_LAUNCH_ID",
    target: config,
    value: readOptionalEnvVar({
      context: loader.context,
      definition: ROOM_SERVER_LAUNCH_ID_ENV,
      env: loader.env,
    }),
  });

  return config;
}
