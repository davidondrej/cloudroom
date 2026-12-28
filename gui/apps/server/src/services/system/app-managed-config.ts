import { readFile } from "node:fs/promises";
import {
  roomAppManagedEnvFileSchema,
  formatRoomAppConfigPath,
  formatRoomAppEnvPath,
  parseRoomAppManagedConfig,
  type RoomAppManagedConfig,
  type RoomAppManagedEnvConfig,
  type RoomAppManagedEnvFile,
} from "@cloudroom/config/app-managed-config";
import {
  validateInferenceFallbackModel,
  validateInferenceModel,
  validateTranscriptionModel,
} from "@cloudroom/config/inference-model";
import { validateOptionalUrl } from "@cloudroom/config/public-url";
import type { ServerLogger, ServerRuntimeConfig } from "../../types.js";
import type { NotificationHub } from "../../ws/hub.js";
import { isFsErrorWithCode } from "../lib/fs-errors.js";

export interface RoomAppManagedConfigReloader {
  reload(args: { notify: boolean }): Promise<void>;
}

function applyManagedProcessEnv(
  baseEnv: NodeJS.ProcessEnv,
  managedEnv: RoomAppManagedEnvConfig,
  managedKeys: Set<string>,
): void {
  for (const key of managedKeys) {
    const baseValue = baseEnv[key];
    if (baseValue === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = baseValue;
    }
  }

  managedKeys.clear();
  for (const [key, value] of Object.entries(managedEnv)) {
    process.env[key] = value;
    managedKeys.add(key);
  }
}

export function applyRoomAppManagedConfig(args: {
  baseConfig: ServerRuntimeConfig;
  managedConfig: RoomAppManagedConfig;
  managedEnvFile: RoomAppManagedEnvFile;
  targetConfig: ServerRuntimeConfig;
}): void {
  const managedConfig = args.managedConfig.config ?? {};
  const managedEnv = args.managedEnvFile.env ?? {};

  args.targetConfig.customModels =
    args.managedConfig.customModels ?? args.baseConfig.customModels;
  args.targetConfig.sharedSkillRoots =
    args.managedConfig.sharedSkillRoots ?? args.baseConfig.sharedSkillRoots;
  args.targetConfig.inferenceModel =
    managedConfig.ROOM_INFERENCE !== undefined
      ? validateInferenceModel(managedConfig.ROOM_INFERENCE)
      : args.baseConfig.inferenceModel;
  args.targetConfig.inferenceFallbackModel =
    managedConfig.ROOM_INFERENCE_FALLBACK !== undefined
      ? validateInferenceFallbackModel(managedConfig.ROOM_INFERENCE_FALLBACK)
      : args.baseConfig.inferenceFallbackModel;
  args.targetConfig.transcriptionModel =
    managedConfig.ROOM_TRANSCRIPTION !== undefined
      ? validateTranscriptionModel(managedConfig.ROOM_TRANSCRIPTION)
      : args.baseConfig.transcriptionModel;
  args.targetConfig.openAiApiKey =
    managedEnv.OPENAI_API_KEY ?? args.baseConfig.openAiApiKey;

  const appUrl =
    managedConfig.ROOM_APP_URL !== undefined
      ? validateOptionalUrl("ROOM_APP_URL", managedConfig.ROOM_APP_URL)
      : args.baseConfig.appUrl;
  if (appUrl === undefined) {
    delete args.targetConfig.appUrl;
  } else {
    args.targetConfig.appUrl = appUrl;
  }
}

async function readOptionalJsonFile<T>(
  filePath: string,
  parse: (raw: unknown) => T,
  fallback: T,
): Promise<T> {
  try {
    return parse(JSON.parse(await readFile(filePath, "utf8")));
  } catch (error) {
    if (isFsErrorWithCode(error, "ENOENT")) {
      return fallback;
    }
    throw error;
  }
}

export async function createRoomAppManagedConfigReloader(args: {
  config: ServerRuntimeConfig;
  hub: NotificationHub;
  logger: ServerLogger;
}): Promise<RoomAppManagedConfigReloader> {
  const baseConfig: ServerRuntimeConfig = { ...args.config };
  const baseEnv = { ...process.env };
  const configPath = formatRoomAppConfigPath(args.config.dataDir);
  const envPath = formatRoomAppEnvPath(args.config.dataDir);
  const managedEnvKeys = new Set<string>();

  async function reload(reloadArgs: { notify: boolean }): Promise<void> {
    const managedConfig = await readOptionalJsonFile<RoomAppManagedConfig>(
      configPath,
      (raw) => parseRoomAppManagedConfig(raw, { logger: args.logger }),
      {},
    );
    const managedEnvFile = await readOptionalJsonFile<RoomAppManagedEnvFile>(
      envPath,
      (raw) => roomAppManagedEnvFileSchema.parse(raw),
      {},
    );
    const nextConfig: ServerRuntimeConfig = { ...args.config };
    applyRoomAppManagedConfig({
      baseConfig,
      managedConfig,
      managedEnvFile,
      targetConfig: nextConfig,
    });
    applyManagedProcessEnv(baseEnv, managedEnvFile.env ?? {}, managedEnvKeys);
    if (nextConfig.appUrl === undefined) {
      delete args.config.appUrl;
    }
    Object.assign(args.config, nextConfig);
    if (reloadArgs.notify) {
      args.hub.notifySystem(["config-changed"]);
    }
  }

  try {
    await reload({ notify: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    args.logger.warn(
      { configPath, error: message },
      "Ignoring invalid Cloudroom managed config during startup",
    );
  }

  return { reload };
}
