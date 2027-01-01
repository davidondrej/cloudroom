import { useEffect, useState, type ReactNode } from "react";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import { appToast } from "@/components/ui/app-toast";
import { getMutationErrorMessage } from "@/lib/display/errors";
import { sdk } from "@/lib/net/sdk";

/** Quick jobs never show it (David, 2026-12-20). */
const SLOW_MS = 30_000;
/** A job that took minutes before is on offer right away (David, 2026-12-21). */
const REPEAT_MS = 2_000;

export function useRanFor(ms: number, startedAt: number): boolean {
  const [ran, setRan] = useState(() => Date.now() - startedAt >= ms);
  useEffect(() => {
    if (ran) return;
    const timer = setTimeout(() => setRan(true), startedAt + ms - Date.now());
    return () => clearTimeout(timer);
  }, [ran, ms, startedAt]);
  return ran;
}

interface GpuOfferProps {
  threadId: string;
  /** The command's own ID. */
  itemId: string;
  startedAt: number;
  className?: string;
  /** Shown while a GPU has nothing to offer. */
  otherwise?: ReactNode;
}

/** "50x faster on a GPU" next to a running command. The server decides whether the job fits and what it says
 *  (docs/scopes/gpus.md, "Slow jobs offer a GPU"); a click shows the approval card while the job keeps running. */
export function GpuOffer({
  threadId,
  itemId,
  startedAt,
  className,
  otherwise = null,
}: GpuOfferProps) {
  const begun = useRanFor(REPEAT_MS, startedAt);
  const slow = useRanFor(SLOW_MS, startedAt);
  const queryClient = useQueryClient();
  const queryKey = ["gpu-offer", threadId, itemId, slow];
  const { data, isPending } = useQuery({
    queryKey,
    enabled: begun,
    queryFn: ({
      signal,
    }): Promise<
      Awaited<ReturnType<typeof sdk.cloudroom.gpuOffer>> & { taken?: boolean }
    > => sdk.cloudroom.gpuOffer({ threadId, itemId, early: !slow }, signal),
    // An early chip stays while the 30-second check runs.
    placeholderData: keepPreviousData,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const offer = data?.offer;
  if (!offer) return isPending || data?.taken ? null : otherwise;

  const accept = () => {
    queryClient.setQueryData(queryKey, { offer: null, taken: true });
    sdk.cloudroom.acceptGpuOffer({ threadId, itemId }).catch((error) => {
      appToast.error("Couldn't move the job to a GPU", {
        description: getMutationErrorMessage({
          error,
          fallbackMessage: "Try again in a minute.",
        }),
      });
      // Still on offer? Then the chip comes back.
      void queryClient.invalidateQueries({ queryKey });
    });
  };
  const [, before, speed, rest] = /^(.* · )?(.*?)( on a GPU)?$/s.exec(
    offer.label,
  )!;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* A span: command rows put it inside their own header button, which clips anything taller than h-5. */}
        <span
          role="button"
          tabIndex={0}
          className={cn(
            "inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-md bg-violet-500/10 px-1.5 text-violet-600 transition-colors animate-in fade-in-0 duration-300 hover:bg-violet-500/20 focus-visible:bg-violet-500/20 focus-visible:outline-none motion-reduce:animate-none dark:bg-violet-400/15 dark:text-violet-400 dark:hover:bg-violet-400/25 dark:focus-visible:bg-violet-400/25",
            className,
          )}
          onClick={(event) => {
            event.stopPropagation();
            accept();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            event.stopPropagation();
            accept();
          }}
        >
          <Icon name="Cpu" className="size-3.5" aria-hidden />
          <span>
            {/* A phone has no room for "Took 21 min last time" next to the command. */}
            <span className="max-sm:hidden">{before}</span>
            <span className="font-medium">{speed}</span>
            {rest}
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent
        side="bottom"
        align="start"
        className="max-w-64 rounded-lg border border-menu-border bg-menu-surface p-3 text-popover-foreground shadow-menu"
      >
        <p className="font-medium">{offer.title}</p>
        <p className="mt-1 text-muted-foreground">{offer.note}</p>
      </TooltipContent>
    </Tooltip>
  );
}
