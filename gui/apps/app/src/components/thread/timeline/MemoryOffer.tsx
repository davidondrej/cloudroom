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
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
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

/** What went wrong on the left, a button on the right (David, 2026-12-27). The click is the approval: no card follows
 *  (David, 2026-12-25). So the note says before it what it does and costs. */
export function ResizeChip({
  icon,
  problem,
  button,
  buttonLabel,
  title,
  note,
  onAnswer,
  className,
}: {
  icon: IconName;
  problem: string;
  button: ReactNode;
  buttonLabel: string;
  title: string;
  note: string;
  onAnswer: (action: "accepted" | "dismissed") => void;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "group/resize inline-flex shrink-0 items-center gap-0.5",
        className,
      )}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex h-5 items-center overflow-hidden rounded-md bg-attention/12 text-[color-mix(in_oklab,var(--attention)_62%,black)] animate-in fade-in-0 duration-300 motion-reduce:animate-none dark:text-attention/90">
            <span className="inline-flex items-center gap-1.5 pr-2 pl-1.5">
              <Icon name={icon} className="size-3.5" aria-hidden />
              {/* A phone has no room for it next to the command. */}
              <span className="max-sm:hidden">{problem}</span>
            </span>
            <span
              {...press(() => onAnswer("accepted"))}
              aria-label={buttonLabel}
              className="inline-flex h-full cursor-pointer items-center bg-attention/25 px-2 font-medium transition-colors hover:bg-attention/40 focus-visible:bg-attention/40 focus-visible:outline-none dark:text-attention"
            >
              {button}
            </span>
          </span>
        </TooltipTrigger>
        <TooltipContent
          side="bottom"
          align="start"
          className="max-w-64 rounded-lg border border-menu-border bg-menu-surface p-3 text-popover-foreground shadow-menu"
        >
          <p className="font-medium">{title}</p>
          <p className="mt-1 text-muted-foreground">{note}</p>
        </TooltipContent>
      </Tooltip>
      <span
        {...press(() => onAnswer("dismissed"))}
        aria-label="Dismiss"
        className="flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none group-hover/resize:opacity-100 pointer-coarse:opacity-100"
      >
        <Icon name="X" className="size-3" aria-hidden />
      </span>
    </span>
  );
}

/** "Out of memory | Click to double" on a command our server killed (docs/scopes/sandboxes.md, "Killed commands offer
 *  more memory"). */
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
    <ResizeChip
      icon="Memory"
      problem="Out of memory"
      button={
        <>
          <span className="pointer-coarse:hidden">Click to double</span>
          {/* A touch screen has no hover, so no note with the price. */}
          <span className="hidden pointer-coarse:inline">
            Double · {price} credits/h
          </span>
        </>
      }
      buttonLabel="Double the memory"
      title="The command needed more memory"
      note={`Give this thread ${offer.gb} GB, for ${price} credits an hour while it's awake. The sandbox restarts when the agent stops. Your files and chat stay.`}
      onAnswer={(action) => void answer(action)}
      className={className}
    />
  );
}
