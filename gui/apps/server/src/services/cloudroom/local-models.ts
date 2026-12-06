import {
  LocalModelLoadError,
  detectLocalInference,
  downloadLocalModel,
  fetchStarterLocalModels,
  findDetectedStarterModel,
  startLocalEngine,
  syncHermesLocalProvidersConfig,
  verifyLocalModelLoadable,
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
  status: "queued" | "starting_engine" | "downloading" | "done" | "error";
  modelId: string;
  modelName: string;
  engine: LocalEngineId | null;
  percent: number | null;
  detail: string | null;
  error: string | null;
  completedModelId: string | null;
  /** Download speed over the last few seconds. Null when the engine reports no byte counts. */
  bytesPerSecond: number | null;
  secondsLeft: number | null;
}

/** How many bytes of a file were downloaded at one moment. */
export interface DownloadSample {
  at: number;
  done: number;
  total: number;
}

const SPEED_WINDOW_MS = 5_000;

/** Keeps the last few seconds of samples. A new file (Ollama pulls several) or the end of a stall starts over. */
export function recordDownloadSample(samples: DownloadSample[], sample: DownloadSample): void {
  const last = samples.at(-1);
  const startsOver =
    last &&
    (sample.done < last.done ||
      sample.total !== last.total ||
      sample.at - last.at >= SPEED_WINDOW_MS);
  if (startsOver) samples.length = 0;
  else if (last && sample.at - last.at < 250) return;
  samples.push(sample);
  // The first sample stays just outside the window, as the point to measure from.
  while (samples.length > 1 && sample.at - samples[1]!.at >= SPEED_WINDOW_MS) samples.shift();
}

/** Speed since the oldest kept sample, and the time left at that speed. Unknown in the first second and during a stall. */
export function downloadSpeed(
  samples: readonly DownloadSample[],
  now: number,
): Pick<LocalModelDownloadSnapshot, "bytesPerSecond" | "secondsLeft"> {
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last || now - first.at < 1_000 || now - last.at >= SPEED_WINDOW_MS) {
    return { bytesPerSecond: null, secondsLeft: null };
  }
  const bytesPerSecond = Math.round(((last.done - first.done) * 1_000) / (now - first.at));
  return {
    bytesPerSecond,
    secondsLeft: bytesPerSecond > 0 ? Math.ceil((last.total - last.done) / bytesPerSecond) : null,
  };
}

export interface LocalModelsSnapshot {
  totalRamGb: number;
  engines: LocalEngineStatus[];
  models: DetectedLocalModel[];
  preferredDownloadEngine: DownloadableLocalEngineId;
  starterModels: StarterLocalModel[];
  /** One entry per starter model the user asked for. One runs at a time; the rest wait as "queued". */
  downloads: LocalModelDownloadSnapshot[];
}

interface DownloadJob {
  model: StarterLocalModel;
  engine: DownloadableLocalEngineId;
  abort: AbortController;
  state: LocalModelDownloadSnapshot;
  samples: DownloadSample[];
}

const jobLists = new WeakMap<AppDeps["db"], DownloadJob[]>();

function jobsFor(deps: AppDeps): DownloadJob[] {
  let jobs = jobLists.get(deps.db);
  if (!jobs) {
    jobs = [];
    jobLists.set(deps.db, jobs);
  }
  return jobs;
}

/** The download queue alone: cheap, so the app's top bar can poll it while a download runs. */
export function downloadsFor(deps: AppDeps): LocalModelDownloadSnapshot[] {
  const now = Date.now();
  return jobsFor(deps).map((job) => ({
    ...job.state,
    ...(job.state.status === "downloading" ? downloadSpeed(job.samples, now) : {}),
  }));
}

function isRunning(job: DownloadJob): boolean {
  return job.state.status === "starting_engine" || job.state.status === "downloading";
}

function invalidateLocalModelCatalogs(deps: AppDeps): void {
  const hostId = readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir });
  if (!hostId) return;
  for (const providerId of ["pi", "acp-hermes-agent"]) {
    deps.lifecycleDedupers.providerModelCatalogs.markProviderStale(hostId, providerId);
  }
}

export async function getLocalModelsSnapshot(deps: AppDeps): Promise<LocalModelsSnapshot> {
  const detection = await detectLocalInference({
    autoStartManaged: true,
    syncLmStudioFallbacks: true,
  });
  const starterModels = await fetchStarterLocalModels(detection.totalRamGb);
  return {
    ...detection,
    starterModels,
    downloads: downloadsFor(deps),
  };
}

/** Starts the next queued download, unless one is already running. Engines install and restart, so only one runs at a time. */
function runNextDownload(deps: AppDeps): void {
  const jobs = jobsFor(deps);
  if (jobs.some(isRunning)) return;
  const job = jobs.find((item) => item.state.status === "queued");
  if (!job) return;
  const { model, abort } = job;
  job.state = {
    ...job.state,
    status: "starting_engine",
    percent: 0,
    detail: `Preparing ${model.displayName}…`,
  };

  void (async () => {
    try {
      const result = await downloadLocalModel(model, {
        engine: job.engine,
        signal: abort.signal,
        onProgress: (progress) => {
          if (abort.signal.aborted) return;
          // A step without byte counts (starting, verifying) shows its text, not a stale speed.
          if (progress.bytes) {
            recordDownloadSample(job.samples, { at: Date.now(), ...progress.bytes });
          } else {
            job.samples.length = 0;
          }
          job.state = {
            ...job.state,
            status: progress.stage,
            percent: progress.percent,
            detail: progress.detail,
          };
        },
      });
      if (abort.signal.aborted) return;
      const updated = await detectLocalInference({ syncLmStudioFallbacks: true });
      await syncHermesLocalProvidersConfig(updated).catch(() => {});
      invalidateLocalModelCatalogs(deps);
      job.state = {
        ...job.state,
        status: "done",
        engine: result.engine,
        percent: 100,
        detail: `${model.displayName} ready`,
        completedModelId: result.modelId,
      };
    } catch (error) {
      if (abort.signal.aborted) return;
      job.state = {
        ...job.state,
        status: "error",
        error: error instanceof Error ? error.message : String(error),
        detail: null,
      };
    } finally {
      runNextDownload(deps);
    }
  })();
}

export async function startLocalModelDownload(
  deps: AppDeps,
  input: { modelId: string; engine?: DownloadableLocalEngineId },
): Promise<LocalModelDownloadSnapshot[]> {
  const detection = await detectLocalInference();
  const starterModels = await fetchStarterLocalModels(detection.totalRamGb);
  const model = starterModels.find((item) => item.id === input.modelId);
  if (!model) {
    throw new ApiError(404, "local_model_not_found", `Unknown starter model "${input.modelId}".`);
  }
  const jobs = jobsFor(deps);
  const existing = jobs.find((job) => job.model.id === model.id);
  if (existing && existing.state.status !== "error") return downloadsFor(deps);
  // A new download clears old failures, this model's included: the user has seen them.
  for (const job of jobs.filter((item) => item.state.status === "error")) {
    jobs.splice(jobs.indexOf(job), 1);
  }
  const engine = input.engine ?? detection.preferredDownloadEngine;
  jobs.push({
    model,
    engine,
    abort: new AbortController(),
    state: {
      status: "queued",
      modelId: model.id,
      modelName: model.displayName,
      engine,
      percent: null,
      detail: null,
      error: null,
      completedModelId: null,
      bytesPerSecond: null,
      secondsLeft: null,
    },
    samples: [],
  });
  runNextDownload(deps);
  return downloadsFor(deps);
}

/** Cancels and forgets one model's download (queued, running, finished, or failed), or all of them. */
export function removeLocalModelDownloads(
  deps: AppDeps,
  modelId?: string,
): LocalModelDownloadSnapshot[] {
  const jobs = jobsFor(deps);
  for (const job of jobs.filter((item) => !modelId || item.model.id === modelId)) {
    job.abort.abort();
    jobs.splice(jobs.indexOf(job), 1);
  }
  runNextDownload(deps);
  return downloadsFor(deps);
}

export type LocalModelUseResult =
  | { ready: true; engine: LocalEngineId; modelId: string }
  | { ready: false; downloads: LocalModelDownloadSnapshot[] };

/**
 * Verifies an already-downloaded starter model can actually load in its engine before
 * selecting it. If an external engine (like LM Studio or an old Ollama) cannot load it,
 * marks it unusable, refreshes local catalogs, and automatically falls back to built-in llama.cpp.
 */
export async function useDetectedLocalModel(
  deps: AppDeps,
  input: { modelId: string; detectedModelId: string; engine: LocalEngineId },
): Promise<LocalModelUseResult> {
  const starterModels = await fetchStarterLocalModels();
  const starter = starterModels.find((item) => item.id === input.modelId);
  try {
    await verifyLocalModelLoadable(input.engine, input.detectedModelId, {
      ...(starter ? { starter } : {}),
    });
    return { ready: true, engine: input.engine, modelId: input.detectedModelId };
  } catch (error) {
    // Only auto-fallback on definitive incompatibility/load errors — never start a multi-GB
    // download on transient network/OOM errors; surface those cleanly instead.
    if (!(error instanceof LocalModelLoadError) || !error.definitive) {
      throw new ApiError(
        502,
        "local_model_load_failed",
        error instanceof Error ? error.message : `${input.engine} failed to load "${input.detectedModelId}".`,
      );
    }
    const updated = await detectLocalInference({
      autoStartManaged: true,
      syncLmStudioFallbacks: true,
    });
    await syncHermesLocalProvidersConfig(updated).catch(() => {});
    invalidateLocalModelCatalogs(deps);
    if (starter) {
      const alternate = findDetectedStarterModel(
        starter,
        updated.models.filter(
          (m) => !(m.engine === input.engine && m.id === input.detectedModelId),
        ),
      );
      if (alternate) {
        return { ready: true, engine: alternate.engine, modelId: alternate.id };
      }
      const downloads = await startLocalModelDownload(deps, {
        modelId: starter.id,
        engine: "llamacpp",
      });
      return { ready: false, downloads };
    }
    throw new ApiError(
      502,
      "local_model_unusable",
      error.message || `${input.engine} cannot load "${input.detectedModelId}".`,
    );
  }
}

export async function startDetectedLocalEngine(
  deps: AppDeps,
  engine: DownloadableLocalEngineId,
): Promise<LocalModelsSnapshot> {
  const ok = await startLocalEngine(engine);
  if (!ok) {
    throw new ApiError(502, "local_engine_start_failed", `Could not start ${engine}.`);
  }
  const detection = await detectLocalInference({
    timeoutMs: 1_000,
    syncLmStudioFallbacks: true,
  });
  await syncHermesLocalProvidersConfig(detection).catch(() => {});
  invalidateLocalModelCatalogs(deps);
  const starterModels = await fetchStarterLocalModels(detection.totalRamGb);
  return {
    ...detection,
    starterModels,
    downloads: downloadsFor(deps),
  };
}
