import { useEffect, useRef } from "react";
import { SYSTEM_EXECUTION_OPTIONS_QUERY_KEY } from "@/hooks/queries/query-keys";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { SystemExecutionOptionsQuery } from "@cloudroom/server-contract";
import type {
  DetectedLocalModel,
  DownloadableLocalEngineId,
  LocalEngineId,
  LocalModelDownloadSnapshot,
  StarterLocalModel,
} from "@cloudroom/sdk";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { sdk } from "@/lib/sdk";
import { restartProviderModels } from "./ModelUnavailable";

export const LOCAL_CAPABLE_PROVIDER_IDS = new Set(["pi", "acp-hermes-agent"]);

export function isLocalCapableProvider(providerId: string): boolean {
  return LOCAL_CAPABLE_PROVIDER_IDS.has(providerId);
}

const NO_DOWNLOADS: LocalModelDownloadSnapshot[] = [];

function isPendingDownload(item: LocalModelDownloadSnapshot): boolean {
  return item.status !== "done" && item.status !== "error";
}

function formatSpeed(bytesPerSecond: number): string {
  const mb = bytesPerSecond / 1e6;
  if (mb >= 10) return `${Math.round(mb)} MB/s`;
  if (mb >= 1) return `${mb.toFixed(1)} MB/s`;
  return `${Math.max(1, Math.round(bytesPerSecond / 1e3))} KB/s`;
}

function formatTimeLeft(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, seconds)}s left`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes} min left`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m left`;
}

/** "112 MB/s · 24s left", or null when the speed is not known (older server, LM Studio, a stall). */
export function describeDownloadSpeed(job: LocalModelDownloadSnapshot): string | null {
  if (!job.bytesPerSecond) return null;
  const speed = formatSpeed(job.bytesPerSecond);
  return job.secondsLeft == null ? speed : `${speed} · ${formatTimeLeft(job.secondsLeft)}`;
}

const LOCAL_MODEL_DOWNLOADS_QUERY_KEY = ["cloudroom-local-model-downloads"] as const;

/**
 * The download to show outside the picker (the top bar): the running one, else a
 * failed one, else one that just finished. Polls only while a download is pending.
 */
export function useBackgroundLocalDownload(): LocalModelDownloadSnapshot | undefined {
  const queryClient = useQueryClient();
  const { data = NO_DOWNLOADS } = useQuery({
    queryKey: LOCAL_MODEL_DOWNLOADS_QUERY_KEY,
    queryFn: ({ signal }) =>
      typeof sdk.cloudroom?.localModelDownloads === "function"
        ? sdk.cloudroom.localModelDownloads(signal)
        : NO_DOWNLOADS,
    refetchInterval: (query) => (query.state.data?.some(isPendingDownload) ? 1_000 : false),
  });
  const finishedId = data.find((item) => item.status === "done")?.modelId;

  // With the picker closed nobody else picks up a finished download: reload the
  // local harnesses' model lists, show "ready" for a moment, then forget it.
  useEffect(() => {
    if (!finishedId) return;
    void queryClient.invalidateQueries({
      predicate: ({ queryKey }) =>
        queryKey[0] === SYSTEM_EXECUTION_OPTIONS_QUERY_KEY &&
        LOCAL_CAPABLE_PROVIDER_IDS.has(String(queryKey[3])),
    });
    const timer = setTimeout(() => {
      void sdk.cloudroom
        .ackLocalModelDownload(finishedId)
        .then((next) => queryClient.setQueryData(LOCAL_MODEL_DOWNLOADS_QUERY_KEY, next))
        .catch(() => {});
    }, 4_000);
    return () => clearTimeout(timer);
  }, [finishedId, queryClient]);

  return (
    data.find((item) => item.status === "starting_engine" || item.status === "downloading") ??
    data.find((item) => item.status === "error") ??
    data.find((item) => item.status === "done")
  );
}

const ENGINE_LABELS: Record<string, string> = {
  ollama: "Ollama",
  lmstudio: "LM Studio",
  llamacpp: "llama.cpp",
  vllm: "vLLM",
  mlx: "MLX",
};

/** The detected local model that is this starter model, if it is already downloaded. Prefers built-in llama.cpp. */
function findInstalled(
  starter: StarterLocalModel,
  detected: DetectedLocalModel[],
  starters: StarterLocalModel[],
): DetectedLocalModel | undefined {
  const exact = (s: StarterLocalModel, id: string) =>
    id === s.ollamaTag.toLowerCase() ||
    id.includes(s.ggufFile.replace(/\.gguf$/iu, "").toLowerCase());
  const repo = (starter.hfRepo.split("/")[1] ?? "").replace(/-gguf$/iu, "").toLowerCase();
  const lmstudioId = starter.lmstudioId?.toLowerCase() ?? "";
  const pick = (matches: DetectedLocalModel[]) =>
    matches.find((m) => m.engine === "llamacpp") ?? matches[0];
  // The loose match skips a file that is another starter's: two starters can share one repo.
  return (
    pick(detected.filter((m) => exact(starter, m.id.toLowerCase()))) ??
    pick(
      detected.filter((m) => {
        const id = m.id.toLowerCase();
        return (
          ((repo !== "" && id.includes(repo)) || (lmstudioId !== "" && id.includes(lmstudioId))) &&
          !starters.some((s) => s !== starter && exact(s, id))
        );
      }),
    )
  );
}

/** Reloads the provider's models and returns the one to select for a local model id (preferring the matching engine). */
async function findProviderModel(
  queryClient: QueryClient,
  providerId: string,
  routing: SystemExecutionOptionsQuery | undefined,
  localModelId: string,
  engine?: LocalEngineId | null,
): Promise<string | undefined> {
  const result = await restartProviderModels(queryClient, providerId, routing);
  const target = localModelId.toLowerCase();
  const bareTarget = target.replace(/\.gguf$/iu, "");
  const matchesTarget = (model: string) => {
    const lower = model.toLowerCase();
    return (
      lower === target ||
      lower.endsWith(`/${target}`) ||
      lower.endsWith(`:${target}`) ||
      lower.includes(bareTarget)
    );
  };
  if (engine) {
    const engineLower = engine.toLowerCase();
    const engineScoped = result.models.filter(
      (m) =>
        m.routeProviderId?.toLowerCase() === engineLower ||
        m.model.toLowerCase().startsWith(`${engineLower}/`) ||
        m.model.toLowerCase().startsWith(`${engineLower}:`),
    );
    const engineMatch = engineScoped.find((m) => matchesTarget(m.model));
    if (engineMatch) return engineMatch.model;
  }
  const matched = result.models.find((m) => matchesTarget(m.model));
  return (matched ?? result.models[0])?.model;
}

export function LocalModelInstaller({
  providerId,
  providerLabel,
  routing,
  onDownloaded,
  onBack,
  onSignIn,
}: {
  providerId: string;
  providerLabel: string;
  routing?: SystemExecutionOptionsQuery;
  onDownloaded?: (modelId: string) => void;
  onBack?: () => void;
  onSignIn?: () => void;
}) {
  const queryClient = useQueryClient();
  const handledCompletionsRef = useRef(new Set<string>());

  const localQuery = useQuery({
    queryKey: ["cloudroom-local-models"],
    queryFn: ({ signal }) =>
      typeof sdk.cloudroom?.localModels === "function"
        ? sdk.cloudroom.localModels(signal)
        : Promise.resolve(null),
    refetchInterval: (query) =>
      query.state.data?.downloads.some(isPendingDownload) ? 1_000 : false,
  });

  const downloads = localQuery.data?.downloads ?? NO_DOWNLOADS;
  const activeDownload = downloads.some(isPendingDownload);
  const setDownloads = (next: LocalModelDownloadSnapshot[]) => {
    // The top bar reads this key, so it shows the download as soon as it starts.
    queryClient.setQueryData(LOCAL_MODEL_DOWNLOADS_QUERY_KEY, next);
    queryClient.setQueryData(
      ["cloudroom-local-models"],
      (prev: typeof localQuery.data) => (prev ? { ...prev, downloads: next } : prev),
    );
  };

  useEffect(() => {
    const finished = downloads.filter(
      (item) =>
        item.status === "done" &&
        item.completedModelId &&
        !handledCompletionsRef.current.has(item.modelId),
    );
    const last = finished.at(-1);
    if (!last?.completedModelId) return;
    for (const item of finished) handledCompletionsRef.current.add(item.modelId);
    // Refetch after the acks, so the new models show as downloaded.
    void Promise.all(
      finished.map((item) =>
        typeof sdk.cloudroom?.ackLocalModelDownload === "function"
          ? sdk.cloudroom.ackLocalModelDownload(item.modelId).catch(() => {})
          : null,
      ),
    ).then(() => queryClient.invalidateQueries({ queryKey: ["cloudroom-local-models"] }));
    queryClient.setQueryData(
      ["cloudroom-local-models"],
      (prev: typeof localQuery.data) =>
        prev
          ? { ...prev, downloads: prev.downloads.filter((item) => item.status !== "done") }
          : prev,
    );
    // Other downloads are still going: refresh the model list, but keep this screen open.
    const stayOpen = downloads.some(isPendingDownload);
    void findProviderModel(queryClient, providerId, routing, last.completedModelId, last.engine).then(
      (model) => {
        if (model && !stayOpen) onDownloaded?.(model);
      },
    );
  }, [downloads, onDownloaded, providerId, queryClient, routing]);

  const startDownload = useMutation({
    mutationFn: (modelId: string) => sdk.cloudroom.downloadLocalModel({ modelId }),
    onSuccess: (next, modelId) => {
      handledCompletionsRef.current.delete(modelId);
      setDownloads(next);
      void queryClient.invalidateQueries({ queryKey: ["cloudroom-local-models"] });
    },
  });

  const selectInstalled = useMutation({
    mutationFn: async (input: { modelId: string; installed: DetectedLocalModel }) => {
      if (typeof sdk.cloudroom?.useLocalModel === "function") {
        const result = await sdk.cloudroom.useLocalModel({
          modelId: input.modelId,
          detectedModelId: input.installed.id,
          engine: input.installed.engine,
        });
        if (!result.ready) {
          return { kind: "fallback" as const, downloads: result.downloads };
        }
        const model = await findProviderModel(
          queryClient,
          providerId,
          routing,
          result.modelId,
          result.engine,
        );
        return { kind: "selected" as const, model };
      }
      const model = await findProviderModel(
        queryClient,
        providerId,
        routing,
        input.installed.id,
        input.installed.engine,
      );
      return { kind: "selected" as const, model };
    },
    onSuccess: (outcome, input) => {
      if (outcome.kind === "fallback") {
        handledCompletionsRef.current.delete(input.modelId);
        setDownloads(outcome.downloads);
        void queryClient.invalidateQueries({ queryKey: ["cloudroom-local-models"] });
        return;
      }
      if (outcome.model) onDownloaded?.(outcome.model);
    },
  });

  const cancelDownload = useMutation({
    mutationFn: (modelId: string) => sdk.cloudroom.cancelLocalModelDownload(modelId),
    onSuccess: setDownloads,
  });

  const startEngine = useMutation({
    mutationFn: async (engine: DownloadableLocalEngineId) => {
      await sdk.cloudroom.startLocalEngine(engine);
      await restartProviderModels(queryClient, providerId, routing);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["cloudroom-local-models"] });
    },
  });

  const data = localQuery.data;
  const stoppedEngines = (data?.engines ?? []).filter(
    (engine): engine is typeof engine & { id: DownloadableLocalEngineId } =>
      engine.installed &&
      !engine.running &&
      (engine.id === "ollama" || engine.id === "lmstudio" || engine.id === "llamacpp"),
  );
  const engineLabel = ENGINE_LABELS[data?.preferredDownloadEngine ?? "llamacpp"] ?? "llama.cpp";

  const failedDownload = downloads.find((item) => item.status === "error");
  const errorMessage =
    (failedDownload ? `${failedDownload.modelName}: ${failedDownload.error}` : null) ??
    (startDownload.error instanceof Error ? startDownload.error.message : null) ??
    (selectInstalled.error instanceof Error ? selectInstalled.error.message : null) ??
    (startEngine.error instanceof Error ? startEngine.error.message : null);

  return (
    <div className="flex min-h-40 flex-1 flex-col gap-2.5 px-2.5 py-2.5 text-xs text-muted-foreground">
      <div className="flex items-center justify-between gap-2 px-0.5">
        <div className="flex items-center gap-1.5 min-w-0">
          {onBack ? (
            <button
              type="button"
              onClick={onBack}
              aria-label="Back to models"
              className="flex size-5 items-center justify-center rounded hover:bg-state-hover text-muted-foreground hover:text-foreground"
            >
              <Icon name="ChevronLeft" className="size-3.5" aria-hidden />
            </button>
          ) : null}
          <span className="truncate font-medium text-foreground">
            Download a local model
          </span>
        </div>
        {data ? (
          <span className="shrink-0 text-[11px] text-subtle-foreground">
            {data.totalRamGb} GB RAM · {engineLabel}
          </span>
        ) : null}
      </div>

      {activeDownload ? (
        <p className="px-0.5 text-[11px] leading-snug text-subtle-foreground">
          Downloading in the background. You can close this.
        </p>
      ) : null}

      {errorMessage ? (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 rounded-lg bg-surface-recessed px-2.5 py-2 text-[11px] leading-snug text-warning-text break-words"
        >
          <span className="min-w-0">{errorMessage}</span>
          {failedDownload ? (
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => cancelDownload.mutate(failedDownload.modelId)}
              className="shrink-0 font-medium underline underline-offset-2 hover:opacity-80"
            >
              Dismiss
            </button>
          ) : null}
        </div>
      ) : null}

      {stoppedEngines.length > 0 && !activeDownload ? (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-surface-recessed px-2.5 py-2">
          <span className="truncate text-foreground">
            {stoppedEngines[0]!.name} is installed but stopped
          </span>
          <Button
            size="sm"
            variant="outline"
            className="h-6 shrink-0 px-2.5 text-[11px]"
            disabled={startEngine.isPending}
            onClick={() => startEngine.mutate(stoppedEngines[0]!.id)}
          >
            {startEngine.isPending ? "Starting…" : `Start ${stoppedEngines[0]!.name}`}
          </Button>
        </div>
      ) : null}

      {localQuery.isLoading ? (
        <div className="flex items-center gap-2 px-1 py-4 text-subtle-foreground">
          <Icon name="Spinner" className="size-3.5 animate-spin" aria-hidden />
          Checking local models…
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          {(data?.starterModels ?? []).map((model) => {
            const lowRam =
              model.recommended === false ||
              (data != null && model.minRamGb > data.totalRamGb);
            const job = downloads.find(
              (item) => item.modelId === model.id && item.status !== "error",
            );
            const running = job != null && job.status !== "queued";
            const installed = findInstalled(model, data?.models ?? [], data?.starterModels ?? []);
            return (
              <div
                key={model.id}
                className="flex flex-col gap-1.5 rounded-lg px-2 py-1.5 hover:bg-state-hover"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 flex-col">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="truncate font-medium text-foreground">
                        {model.displayName}
                      </span>
                      {lowRam ? (
                        <span
                          title={`Needs ${model.minRamGb} GB+ RAM (this computer has ${data?.totalRamGb ?? "?"} GB)`}
                          className="inline-flex shrink-0 items-center gap-1 rounded bg-warning-text/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-warning-text"
                        >
                          <Icon name="AlertTriangle" className="size-2.5" aria-hidden />
                          Low RAM
                        </span>
                      ) : null}
                    </div>
                    <span className="truncate text-[11px] tabular-nums text-subtle-foreground">
                      {running
                        ? (describeDownloadSpeed(job) ??
                          job.detail ??
                          `Downloading via ${ENGINE_LABELS[job.engine ?? ""] ?? "local runtime"}…`)
                        : `${model.sizeGb} GB · ${model.minRamGb} GB+ RAM`}
                    </span>
                  </div>
                  {job ? (
                    <div className="flex shrink-0 items-center gap-1">
                      <span className="tabular-nums text-[11px]">
                        {!running
                          ? "Queued"
                          : job.percent !== null
                            ? `${job.percent}%`
                            : "Working…"}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 px-2 text-[11px]"
                        disabled={cancelDownload.isPending}
                        onClick={() => cancelDownload.mutate(model.id)}
                      >
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-6 shrink-0 gap-1 border-transparent bg-surface-recessed px-2 text-[11px] hover:bg-foreground/10"
                      disabled={
                        startDownload.isPending ||
                        (selectInstalled.isPending && selectInstalled.variables?.modelId === model.id)
                      }
                      onClick={() =>
                        installed
                          ? selectInstalled.mutate({ modelId: model.id, installed })
                          : startDownload.mutate(model.id)
                      }
                    >
                      <Icon name={installed ? "Check" : "Download"} className="size-3" aria-hidden />
                      {installed
                        ? selectInstalled.isPending && selectInstalled.variables?.modelId === model.id
                          ? "Checking…"
                          : "Use"
                        : "Download"}
                    </Button>
                  )}
                </div>
                {running ? (
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/10">
                    <div
                      className="h-full rounded-full bg-foreground/75 transition-all duration-200"
                      style={{ width: `${job.percent ?? 15}%` }}
                    />
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {onSignIn && !onBack ? (
        <div className="mt-auto flex items-center justify-between border-t border-foreground/[0.07] pt-2 px-0.5">
          <span className="text-[11px] text-subtle-foreground">
            Using {providerLabel} with a cloud key?
          </span>
          <button
            type="button"
            aria-label={`Sign in to ${providerLabel}`}
            onClick={onSignIn}
            className="text-[11px] font-medium text-foreground underline underline-offset-2 hover:opacity-80"
          >
            Sign in
          </button>
        </div>
      ) : null}
    </div>
  );
}
