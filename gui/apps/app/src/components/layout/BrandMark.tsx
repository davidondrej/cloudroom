import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { LocalModelDownloadSnapshot } from "@cloudroom/sdk";
import { RoomLogo } from "@/components/ui/cloudroom-logo";
import {
  LOCAL_MODEL_DOWNLOADS_QUERY_KEY,
  SYSTEM_EXECUTION_OPTIONS_QUERY_KEY,
} from "@/hooks/queries/query-keys";
import { refreshPiHealth } from "@/hooks/queries/system-queries";
import { useBrandMark } from "@/hooks/useBrandMark";
import {
  CHROME_ROW_CLASS,
  MACOS_CHROME_CONTROL_AXIS_CLASS,
} from "@/lib/room-desktop";
import { sdk } from "@/lib/net/sdk";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";

const NO_DOWNLOADS: LocalModelDownloadSnapshot[] = [];
const LOCAL_CAPABLE_PROVIDERS = new Set(["pi", "acp-hermes-agent"]);

function isPendingDownload(item: LocalModelDownloadSnapshot): boolean {
  return item.status !== "done" && item.status !== "error";
}

function useBackgroundLocalDownload(): LocalModelDownloadSnapshot | undefined {
  const queryClient = useQueryClient();
  const { data = NO_DOWNLOADS } = useQuery({
    queryKey: LOCAL_MODEL_DOWNLOADS_QUERY_KEY,
    queryFn: ({ signal }) =>
      typeof sdk.cloudroom?.localModelDownloads === "function"
        ? sdk.cloudroom.localModelDownloads(signal)
        : NO_DOWNLOADS,
    refetchInterval: (query) =>
      query.state.data?.some(isPendingDownload) ? 1_000 : false,
  });
  const finishedId = data.find((item) => item.status === "done")?.modelId;

  useEffect(() => {
    if (!finishedId) return;
    void refreshPiHealth(queryClient, undefined, true);
    void queryClient.invalidateQueries({
      predicate: ({ queryKey }) =>
        queryKey[0] === SYSTEM_EXECUTION_OPTIONS_QUERY_KEY &&
        LOCAL_CAPABLE_PROVIDERS.has(String(queryKey[3])),
    });
    const timer = setTimeout(() => {
      void sdk.cloudroom
        .ackLocalModelDownload(finishedId)
        .then((next) =>
          queryClient.setQueryData(LOCAL_MODEL_DOWNLOADS_QUERY_KEY, next),
        )
        .catch(() => {});
    }, 4_000);
    return () => clearTimeout(timer);
  }, [finishedId, queryClient]);

  return (
    data.find(
      (item) =>
        item.status === "starting_engine" || item.status === "downloading",
    ) ??
    data.find((item) => item.status === "error") ??
    data.find((item) => item.status === "done")
  );
}

/**
 * The Cloudroom logo and name, shown in the top bar (Settings > Appearance).
 * While a local model downloads, it takes turns with the download's name and
 * percent, so the model picker can be closed (docs/scopes/local-models.md).
 */
export function BrandMark() {
  const download = useBackgroundLocalDownload();
  const mark = (
    <>
      <RoomLogo className="size-[1.125rem] rounded-[22%]" />
      <span>
        cloudroom
        <span className="ml-[0.08em] inline-block size-[0.18em] bg-primary" />
      </span>
    </>
  );
  const failed = download?.status === "error";
  const done = download?.status === "done";
  return (
    <div
      data-testid="app-brand-mark"
      aria-hidden="true"
      className={cn(
        "pointer-events-none flex shrink-0 items-center gap-2 px-3 text-base leading-none font-semibold tracking-[-0.035em] text-foreground",
        download && "relative overflow-hidden py-1.5",
      )}
    >
      {download ? (
        <>
          {/* A finished download shows "ready" alone until it clears. */}
          {done ? null : (
            <span className="room-brand-swap-mark absolute inset-0 flex items-center justify-center gap-2">
              {mark}
            </span>
          )}
          <span
            data-testid="app-brand-mark-download"
            className={cn(
              "flex items-center gap-1.5 whitespace-nowrap text-[13px] font-medium tracking-normal",
              !done && "room-brand-swap-status",
            )}
          >
            <Icon
              name={failed ? "AlertTriangle" : done ? "Check" : "Download"}
              className={cn("size-3.5", failed ? "text-warning-text" : "text-primary")}
              aria-hidden
            />
            <span className="max-w-52 truncate">{download.modelName}</span>
            <span className="tabular-nums text-subtle-foreground">
              {failed ? "failed" : done ? "ready" : `${download.percent ?? 0}%`}
            </span>
          </span>
        </>
      ) : (
        mark
      )}
    </div>
  );
}

/** For screens with no page header: the same name, centered in the top row. */
export function TopRowBrandMark({
  usesDesktopChrome,
}: {
  usesDesktopChrome: boolean;
}) {
  const [enabled] = useBrandMark();
  if (!enabled) {
    return null;
  }
  return (
    <div
      className={cn(
        CHROME_ROW_CLASS,
        "pointer-events-none absolute inset-x-0 top-0 z-10 justify-center",
        usesDesktopChrome && MACOS_CHROME_CONTROL_AXIS_CLASS,
      )}
    >
      <BrandMark />
    </div>
  );
}
