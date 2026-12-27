import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { appToast } from "@/components/ui/app-toast";
import { getMutationErrorMessage } from "@/lib/display/errors";
import { inNativeApp } from "@/lib/native-app";
import { sdk } from "@/lib/net/sdk";
import { useRanFor } from "./GpuOffer.js";
import { ResizeChip } from "./MemoryOffer.js";

/** Quick commands never ask. */
const SLOW_MS = 60_000;

/** "CPU maxed out | Click to double" on a running command (docs/scopes/sandboxes.md, "Slow commands offer more CPUs").
 *  The server decides, and says when asking again can change its answer. Only the open chat asks. */
export function CpuOffer({
  threadId,
  itemId,
  startedAt,
  className,
}: {
  threadId: string;
  /** The command's own ID. */
  itemId: string;
  startedAt: number;
  className?: string;
}) {
  const slow = useRanFor(SLOW_MS, startedAt);
  const queryClient = useQueryClient();
  const queryKey = ["cpu-offer", threadId, itemId];
  const { data } = useQuery({
    queryKey,
    // As with the memory chip: nothing to buy in the phone apps.
    enabled: slow && !inNativeApp(),
    queryFn: ({
      signal,
    }): Promise<
      Awaited<ReturnType<typeof sdk.cloudroom.cpuOffer>> & { taken?: boolean }
    > => sdk.cloudroom.cpuOffer({ threadId }, signal),
    refetchInterval: (query) => query.state.data?.againMs ?? false,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const cpus = data?.cpus;
  if (!cpus) return null;

  if (data.taken) {
    return (
      <span
        className={cn(
          "inline-flex h-5 shrink-0 items-center gap-1.5 rounded-md bg-foreground/[0.07] px-1.5 text-foreground/75 animate-in fade-in-0 duration-300 motion-reduce:animate-none",
          className,
        )}
      >
        <Icon name="Check" className="size-3.5" aria-hidden />
        {cpus} CPUs next time
      </span>
    );
  }

  const answer = (action: "accepted" | "dismissed") => {
    queryClient.setQueryData(
      queryKey,
      action === "accepted" ? { cpus, taken: true } : {},
    );
    sdk.cloudroom
      .answerCpuOffer({ threadId, action })
      .catch((error: unknown) => {
        if (action === "dismissed") return;
        appToast.error("Couldn't double the CPUs", {
          description: getMutationErrorMessage({
            error,
            fallbackMessage: "Try again in a minute.",
          }),
        });
        // Still on offer? Then the chip comes back.
        void queryClient.resetQueries({ queryKey });
      });
  };

  return (
    <ResizeChip
      icon="Cpu"
      problem="CPU maxed out"
      button={
        <>
          <span className="pointer-coarse:hidden">Click to double</span>
          <span className="hidden pointer-coarse:inline">Tap to double</span>
        </>
      }
      buttonLabel="Double the CPUs"
      title="This command needs more CPUs"
      note={`Get ${cpus} when the agent stops, at the same price per CPU-hour. The sandbox restarts then. Your files and chat stay.`}
      onAnswer={answer}
      className={className}
    />
  );
}
