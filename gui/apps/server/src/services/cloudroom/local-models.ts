import {
  detectLocalInference,
  downloadLocalModel,
  fetchStarterLocalModels,
  startLocalEngine,
  syncHermesLocalProvidersConfig,
  type DetectedLocalModel,
  type DownloadableLocalEngineId,
  type LocalEngineId,
  type LocalEngineStatus,
  type StarterLocalModel,
} from "@cloudroom/process-utils/local-models";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { readPrimaryHostIdFromDataDir } from "../hosts/primary-host.js";

export interface LocalModelDownloadSnapshot {
  status: "idle" | "starting_engine" | "downloading" | "done" | "error";
  modelId: string | null;
  modelName: string | null;
  engine: LocalEngineId | null;
  percent: number | null;
  detail: string | null;
  error: string | null;
  completedModelId: string | null;
}

export interface LocalModelsSnapshot {
  totalRamGb: number;
  engines: LocalEngineStatus[];
  models: DetectedLocalModel[];
  preferredDownloadEngine: DownloadableLocalEngineId;
  starterModels: StarterLocalModel[];
  download: LocalModelDownloadSnapshot;
}

interface DownloadController {
  generation: number;
  abort: AbortController | null;
  state: LocalModelDownloadSnapshot;
}

const controllers = new WeakMap<AppDeps["db"], DownloadController>();

function idleDownloadState(): LocalModelDownloadSnapshot {
  return {
    status: "idle",
    modelId: null,
    modelName: null,
    engine: null,
    percent: null,
    detail: null,
    error: null,
    completedModelId: null,
  };
}

function controllerFor(deps: AppDeps): DownloadController {
  let controller = controllers.get(deps.db);
  if (!controller) {
    controller = { generation: 0, abort: null, state: idleDownloadState() };
    controllers.set(deps.db, controller);
  }
  return controller;
}

function invalidateLocalModelCatalogs(deps: AppDeps): void {
  const hostId = readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir });
  if (!hostId) return;
  for (const providerId of ["pi", "acp-hermes-agent"]) {
    deps.lifecycleDedupers.providerModelCatalogs.markProviderStale(hostId, providerId);
  }
}

export async function getLocalModelsSnapshot(deps: AppDeps): Promise<LocalModelsSnapshot> {
  const detection = await detectLocalInference({ autoStartManaged: true });
  const starterModels = await fetchStarterLocalModels(detection.totalRamGb);
  return {
    ...detection,
    starterModels,
    download: { ...controllerFor(deps).state },
  };
}

export async function startLocalModelDownload(
  deps: AppDeps,
  input: { modelId: string; engine?: DownloadableLocalEngineId },
): Promise<LocalModelDownloadSnapshot> {
  const controller = controllerFor(deps);
  if (
    controller.state.status === "starting_engine" ||
    controller.state.status === "downloading"
  ) {
    throw new ApiError(409, "local_model_download_busy", "Another local model download is already running.");
  }
  const detection = await detectLocalInference();
  const starterModels = await fetchStarterLocalModels(detection.totalRamGb);
  const model = starterModels.find((item) => item.id === input.modelId);
  if (!model) {
    throw new ApiError(404, "local_model_not_found", `Unknown starter model "${input.modelId}".`);
  }
  const engine = input.engine ?? detection.preferredDownloadEngine;
  const generation = ++controller.generation;
  const abort = new AbortController();
  controller.abort = abort;
  controller.state = {
    status: "starting_engine",
    modelId: model.id,
    modelName: model.displayName,
    engine,
    percent: 0,
    detail: `Preparing ${model.displayName}…`,
    error: null,
    completedModelId: null,
  };

  void (async () => {
    try {
      const result = await downloadLocalModel(model, {
        engine,
        signal: abort.signal,
        onProgress: (progress) => {
          if (controller.generation !== generation) return;
          controller.state = {
            ...controller.state,
            status: progress.stage,
            percent: progress.percent,
            detail: progress.detail,
          };
        },
      });
      if (controller.generation !== generation) return;
      const updated = await detectLocalInference();
      await syncHermesLocalProvidersConfig(updated).catch(() => {});
      invalidateLocalModelCatalogs(deps);
      controller.state = {
        status: "done",
        modelId: model.id,
        modelName: model.displayName,
        engine: result.engine,
        percent: 100,
        detail: `${model.displayName} ready`,
        error: null,
        completedModelId: result.modelId,
      };
    } catch (error) {
      if (controller.generation !== generation) return;
      if (abort.signal.aborted) {
        controller.state = idleDownloadState();
        return;
      }
      controller.state = {
        ...controller.state,
        status: "error",
        error: error instanceof Error ? error.message : String(error),
        detail: null,
      };
    } finally {
      if (controller.generation === generation) {
        controller.abort = null;
      }
    }
  })();

  return { ...controller.state };
}

export function cancelLocalModelDownload(deps: AppDeps): LocalModelDownloadSnapshot {
  const controller = controllerFor(deps);
  controller.generation += 1;
  controller.abort?.abort();
  controller.abort = null;
  controller.state = idleDownloadState();
  return { ...controller.state };
}

export function ackLocalModelDownload(deps: AppDeps): LocalModelDownloadSnapshot {
  const controller = controllerFor(deps);
  if (controller.state.status === "done" || controller.state.status === "error") {
    controller.state = idleDownloadState();
  }
  return { ...controller.state };
}

export async function startDetectedLocalEngine(
  deps: AppDeps,
  engine: DownloadableLocalEngineId,
): Promise<LocalModelsSnapshot> {
  const ok = await startLocalEngine(engine);
  if (!ok) {
    throw new ApiError(502, "local_engine_start_failed", `Could not start ${engine}.`);
  }
  const detection = await detectLocalInference({ timeoutMs: 1_000 });
  await syncHermesLocalProvidersConfig(detection).catch(() => {});
  invalidateLocalModelCatalogs(deps);
  const starterModels = await fetchStarterLocalModels(detection.totalRamGb);
  return {
    ...detection,
    starterModels,
    download: { ...controllerFor(deps).state },
  };
}
