import {
  createContext,
  useContext,
  useMemo,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ThreadTimelineViewRow } from "@cloudroom/thread-view";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import { appToast } from "@/components/ui/app-toast";
import {
  useCloudroomThread,
  type CloudMemoryOffer,
} from "@/hooks/queries/cloudroom-queries";
import { getMutationErrorMessage } from "@/lib/display/errors";
import { inNativeApp } from "@/lib/native-app";
import { sdk } from "@/lib/net/sdk";

const MemoryOfferContext = createContext<{
  rowId: string;
  offer: CloudMemoryOffer;
} | null>(null);

/** The one top-level line that shows the offer: the killed command, or the closed line that holds it. */
function findOfferRowId(
  rows: readonly ThreadTimelineViewRow[],
  { itemId, sequence }: CloudMemoryOffer,
): string | null {
  const isCommand = (row: ThreadTimelineViewRow) =>
    row.kind === "work" &&
    ((row.workKind === "command" && row.callId === itemId) ||
      (row.workKind === "workflow" && row.itemId === itemId));
  const row = rows.find(
    (row) =>
      isCommand(row) ||
      ((row.kind === "bundle-summary" || row.kind === "step-summary") &&
        row.children.some(isCommand)) ||
      (row.kind === "turn" &&
        row.summaryCount > 0 &&
        row.sourceSeqStart <= sequence &&
        sequence <= row.sourceSeqEnd),
  );
  return row?.id ?? null;
}

/** Reads the status the open chat polls anyway. Its own component, so a poll never re-renders the timeline. */
export function MemoryOfferProvider({
  threadId = "",
  rows,
  children,
}: {
  threadId?: string;
  rows: readonly ThreadTimelineViewRow[];
  children: ReactNode;
}) {
  const offer = useCloudroomThread(threadId, false).data?.memoryOffer;
  const shown = useMemo(() => {
    // Apple's rules: nothing with a price in the phone apps.
    const rowId = offer && !inNativeApp() ? findOfferRowId(rows, offer) : null;
    return offer && rowId !== null ? { rowId, offer } : null;
  }, [offer, rows]);
  return (
    <MemoryOfferContext.Provider value={shown}>
      {children}
    </MemoryOfferContext.Provider>
  );
}

/** The offer, on the one line that shows it. */
export function useMemoryOffer(rowId: string): CloudMemoryOffer | null {
  const shown = useContext(MemoryOfferContext);
  return shown?.rowId === rowId ? shown.offer : null;
}

/** A span: timeline lines put it inside their own header button. */
const press = (act: () => void) => ({
  role: "button",
  tabIndex: 0,
  onClick: (event: MouseEvent) => {
    event.stopPropagation();
    act();
  },
  onKeyDown: (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    act();
  },
});

/** "Out of memory · Double it" on a command our server killed (docs/scopes/sandboxes.md, "Killed commands offer more
 *  memory"). The click is the approval: no card follows (David, 2026-12-25). So the price shows before it. */
export function MemoryOffer({
  threadId,
  offer,
  className,
}: {
  threadId: string;
  offer: CloudMemoryOffer;
  className?: string;
}) {
  const queryClient = useQueryClient();
  const price = offer.creditsPerHour.toLocaleString("en-US");
  const answer = async (action: "accepted" | "dismissed") => {
    const queryKey = ["cloudroom-thread", threadId];
    // One toast: a refusal replaces it. The "Sandbox upgraded" card in the chat confirms it.
    const id = `memory-offer-${threadId}`;
    if (action === "accepted") {
      appToast.message(`This thread is getting ${offer.gb} GB of memory`, {
        id,
        description: "Its sandbox restarts as soon as the agent stops.",
      });
    }
    await queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData<{ memoryOffer: unknown } | null>(
      queryKey,
      (status) => status && { ...status, memoryOffer: null },
    );
    await sdk.cloudroom
      .answerMemoryOffer({ threadId, action })
      .catch((error: unknown) => {
        if (action === "dismissed") return;
        appToast.error("Couldn't double the memory", {
          id,
          description: getMutationErrorMessage({
            error,
            fallbackMessage: "Try again in a minute.",
          }),
        });
      });
    // Still on offer? Then the chip comes back.
    void queryClient.invalidateQueries({ queryKey });
  };

  return (
    <span
      className={cn(
        "group/memory inline-flex shrink-0 items-center gap-0.5",
        className,
      )}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            {...press(() => void answer("accepted"))}
            className="inline-flex h-5 cursor-pointer items-center gap-1.5 rounded-md bg-attention/12 px-1.5 text-[color-mix(in_oklab,var(--attention)_62%,black)] transition-colors animate-in fade-in-0 duration-300 hover:bg-attention/20 focus-visible:bg-attention/20 focus-visible:outline-none motion-reduce:animate-none dark:text-attention/90"
          >
            <Icon name="Memory" className="size-3.5" aria-hidden />
            <span className="pointer-coarse:hidden">
              Out of memory · <span className="font-medium">Double it</span>
            </span>
            {/* A touch screen has no hover, so no note with the price. */}
            <span className="hidden text-xs pointer-coarse:inline">
              <span className="font-medium">Double memory</span> · {price}{" "}
              credits/h
            </span>
          </span>
        </TooltipTrigger>
        <TooltipContent
          side="bottom"
          align="start"
          className="max-w-64 rounded-lg border border-menu-border bg-menu-surface p-3 text-popover-foreground shadow-menu"
        >
          <p className="font-medium">The command needed more memory</p>
          <p className="mt-1 text-muted-foreground">
            Give this thread {offer.gb} GB, for {price} credits an hour while
            it&apos;s awake. The sandbox restarts when the agent stops. Your
            files and chat stay.
          </p>
        </TooltipContent>
      </Tooltip>
      <span
        {...press(() => void answer("dismissed"))}
        aria-label="Dismiss"
        className="flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none group-hover/memory:opacity-100 pointer-coarse:opacity-100"
      >
        <Icon name="X" className="size-3" aria-hidden />
      </span>
    </span>
  );
}
