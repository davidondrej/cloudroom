import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SystemExecutionOptionsQuery } from "@cloudroom/server-contract";
import type { DownloadableLocalEngineId } from "@cloudroom/sdk";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { sdk } from "@/lib/sdk";
import { restartProviderModels } from "./ModelUnavailable";

export const LOCAL_CAPABLE_PROVIDER_IDS = new Set(["pi", "acp-hermes-agent"]);

export function isLocalCapableProvider(providerId: string): boolean {
  return LOCAL_CAPABLE_PROVIDER_IDS.has(providerId);
}

const ENGINE_LABELS: Record<string, string> = {
  ollama: "Ollama",
  lmstudio: "LM Studio",
  llamacpp: "llama.cpp",
  vllm: "vLLM",
  mlx: "MLX",
};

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
  const handledCompletionRef = useRef<string | null>(null);

  const localQuery = useQuery({
    queryKey: ["cloudroom-local-models"],
    queryFn: ({ signal }) =>
      typeof sdk.cloudroom?.localModels === "function"
        ? sdk.cloudroom.localModels(signal)
        : Promise.resolve(null),
    refetchInterval: (query) => {
      const status = query.state.data?.download.status;
      return status === "starting_engine" || status === "downloading" ? 1_000 : false;
    },
  });

  const download = localQuery.data?.download;
  const activeDownload =
    download?.status === "starting_engine" || download?.status === "downloading";

  useEffect(() => {
    if (download?.status !== "done" || !download.completedModelId) return;
    const key = `${download.engine ?? ""}:${download.completedModelId}`;
    if (handledCompletionRef.current === key) return;
    handledCompletionRef.current = key;
    const completedId = download.completedModelId;
    if (typeof sdk.cloudroom?.ackLocalModelDownload === "function") {
      void sdk.cloudroom.ackLocalModelDownload().catch(() => {});
    }
    queryClient.setQueryData(
      ["cloudroom-local-models"],
      (prev: typeof localQuery.data) =>
        prev
          ? {
              ...prev,
              download: {
                status: "idle" as const,
                modelId: null,
                modelName: null,
                engine: null,
                percent: null,
                detail: null,
                error: null,
                completedModelId: null,
              },
            }
          : prev,
    );
    void restartProviderModels(queryClient, providerId, routing).then((result) => {
      const target = completedId.toLowerCase();
      const matched = result.models.find(
        (m) =>
          m.model.toLowerCase() === target ||
          m.model.toLowerCase().endsWith(`/${target}`) ||
          m.model.toLowerCase().endsWith(`:${target}`) ||
          m.model.toLowerCase().includes(target.replace(/\.gguf$/iu, "")),
      );
      if (matched) onDownloaded?.(matched.model);
      else if (result.models[0]) onDownloaded?.(result.models[0].model);
    });
  }, [download, onDownloaded, providerId, queryClient, routing]);

  const startDownload = useMutation({
    mutationFn: (modelId: string) => sdk.cloudroom.downloadLocalModel({ modelId }),
    onSuccess: (snapshot) => {
      handledCompletionRef.current = null;
      queryClient.setQueryData(
        ["cloudroom-local-models"],
        (prev: typeof localQuery.data) => (prev ? { ...prev, download: snapshot } : prev),
      );
      void queryClient.invalidateQueries({ queryKey: ["cloudroom-local-models"] });
    },
  });

  const cancelDownload = useMutation({
    mutationFn: () => sdk.cloudroom.cancelLocalModelDownload(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["cloudroom-local-models"] });
    },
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

  const errorMessage =
    (download?.status === "error" ? download.error : null) ??
    (startDownload.error instanceof Error ? startDownload.error.message : null) ??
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

      {errorMessage && !activeDownload ? (
        <div
          role="alert"
          className="rounded-lg bg-surface-recessed px-2.5 py-2 text-[11px] leading-snug text-warning-text break-words"
        >
          {errorMessage}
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

      {activeDownload && download ? (
        <div className="flex flex-col gap-2 rounded-lg bg-surface-recessed p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-medium text-foreground">
              {download.modelName ?? "Downloading model"}
            </span>
            <span className="shrink-0 tabular-nums text-[11px]">
              {download.percent !== null ? `${download.percent}%` : "Working…"}
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/10">
            <div
              className="h-full rounded-full bg-foreground/75 transition-all duration-200"
              style={{ width: `${download.percent ?? 15}%` }}
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-[11px]">
              {download.detail ?? `Downloading via ${ENGINE_LABELS[download.engine ?? ""] ?? "local runtime"}…`}
            </span>
            <Button
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              disabled={cancelDownload.isPending}
              onClick={() => cancelDownload.mutate()}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : localQuery.isLoading ? (
        <div className="flex items-center gap-2 px-1 py-4 text-subtle-foreground">
          <Icon name="Spinner" className="size-3.5 animate-spin" aria-hidden />
          Checking local models…
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          {(data?.starterModels ?? []).map((model) => (
            <div
              key={model.id}
              className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-state-hover"
            >
              <div className="flex min-w-0 flex-1 flex-col">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="truncate font-medium text-foreground">
                    {model.displayName}
                  </span>
                  {model.uncensored ? (
                    <span className="shrink-0 rounded bg-foreground/10 px-1 py-0.5 text-[10px] leading-none text-foreground">
                      Uncensored
                    </span>
                  ) : null}
                </div>
                <span className="truncate text-[11px] text-subtle-foreground">
                  {model.sizeGb} GB · {model.minRamGb} GB+ RAM
                </span>
              </div>
              <Button
                size="sm"
                variant="outline"
                className="h-6 shrink-0 gap-1 border-transparent bg-surface-recessed px-2 text-[11px] hover:bg-foreground/10"
                disabled={startDownload.isPending || activeDownload}
                onClick={() => startDownload.mutate(model.id)}
              >
                <Icon name="Download" className="size-3" aria-hidden />
                Download
              </Button>
            </div>
          ))}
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
