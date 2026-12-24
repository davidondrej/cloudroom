import { useMutation, useQuery } from "@tanstack/react-query";
import { Icon } from "@cloudroom/shared-ui/icon";
import { appToast } from "@/components/ui/app-toast";
import { getMutationErrorMessage } from "@/lib/display/errors";
import { sdk } from "@/lib/net/sdk";
import { timelineRowHeaderClassName } from "./TimelineRowHeader.js";

/** "Do this every day at 9:00?" under a finished job worth repeating (docs/scopes/loops.md, "Finished jobs offer a loop").
 *  Mounted only while the thread rests, so it asks each time the agent stops. The server decides whether and what to offer.
 *  It hides while a plugin's line, like the Director's, fills the slot right above it. */
export function LoopOffer({ threadId }: { threadId: string }) {
  const { data } = useQuery({
    queryKey: ["loop-offer", threadId],
    queryFn: ({ signal }) => sdk.cloudroom.loopOffer({ threadId }, signal),
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const answer = useMutation({
    mutationFn: (action: "accepted" | "dismissed") =>
      sdk.cloudroom.loopOffer({ threadId, action }),
    onError: (error) =>
      appToast.error("That didn't work", {
        description: getMutationErrorMessage({
          error,
          fallbackMessage: "Try again in a minute.",
        }),
      }),
  });
  if (!data?.offer || answer.isPending || answer.isSuccess) return null;
  return (
    <div
      data-message-column=""
      className="group/loop w-full pt-3 duration-500 animate-in fade-in-0 [:not(:empty)+&]:hidden"
    >
      <div
        className={`flex items-center gap-2 text-sm text-subtle-foreground ${timelineRowHeaderClassName("default")}`}
      >
        <Icon name="Repeat" className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
        <span className="text-foreground">Loop</span>
        <span className="min-w-0">{data.offer.say}?</span>
        <button
          type="button"
          className="shrink-0 cursor-pointer font-medium text-primary-text underline-offset-2 hover:underline"
          onClick={() => answer.mutate("accepted")}
        >
          Turn on
        </button>
        <button
          type="button"
          aria-label="Dismiss"
          className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover/loop:opacity-100 pointer-coarse:opacity-100"
          onClick={() => answer.mutate("dismissed")}
        >
          <Icon name="X" className="size-3" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
