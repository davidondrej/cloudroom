import {
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { atom, useAtomValue, useSetAtom, type useStore } from "jotai";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { durationToCompactString } from "@cloudroom/thread-view/utils";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@cloudroom/shared-ui/hover-card";
import type { ThreadPurpose } from "@cloudroom/domain";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Icon } from "@cloudroom/shared-ui/icon";
import { formatRelativeTime } from "@/lib/relative-time";
import { createSyncedPreferenceAtom } from "@/lib/ui-preferences/synced-preference-atom";
import { fetchWithAppSurface } from "@/lib/app-surface";
import { useLoopLines, type LoopLine } from "@/lib/loop-threads";
import { useOptionalPaneContext } from "@/views/thread-detail/PaneContext";

export const threadPurposeShowInSidebarAtom = createSyncedPreferenceAtom(
  "threadPurpose.showInSidebar",
);

// The loops that started or wake a thread (#1136), in both cards (David, 2026-11-27): a lime strip on top of the
// sidebar card (design B), black chips under the note in the title card (design C). Names wrap, never cut off.
function LoopStrip({ loops, alone }: { loops: LoopLine[]; alone: boolean }) {
  return (
    <div
      className={cn(
        "-mx-3.5 space-y-0.5 bg-primary px-3.5 py-2 text-xs text-primary-foreground",
        alone ? "-my-3 rounded-md" : "-mt-3 mb-3 rounded-t-md",
      )}
    >
      {loops.map(([verb, names], index) => (
        <div key={index} className="flex items-baseline gap-1.5">
          <span className="shrink-0 opacity-70">{verb}</span>
          <span className="min-w-0 font-semibold break-words">{names}</span>
        </div>
      ))}
    </div>
  );
}

function LoopChips({ loops }: { loops: LoopLine[] }) {
  return (
    <div className="flex flex-col items-start gap-1.5">
      {loops.map(([verb, names], index) => (
        <span
          key={index}
          className="max-w-full rounded-lg bg-black px-2.5 py-1 font-mono text-[11px] break-words text-white dark:text-primary"
        >
          {verb.toLowerCase()} · {names}
        </span>
      ))}
    </div>
  );
}

export type SidebarPurposeCard = { purpose: ThreadPurpose | null; loops: LoopLine[] };

/** The sidebar card for a thread, or null: it shows a purpose, loops, or both, unless Settings turned it off. */
export function useSidebarPurposeCard(threadId: string, purpose: ThreadPurpose | null): SidebarPurposeCard | null {
  const show = useAtomValue(threadPurposeShowInSidebarAtom);
  const loops = useLoopLines(threadId);
  return show && (purpose || loops.length) ? { purpose, loops } : null;
}

function ThreadPurposeCardBody({ purpose, loops }: SidebarPurposeCard) {
  return (
    <>
      <span
        aria-hidden
        className={cn(
          "absolute -top-[5px] left-2.5 size-2.5 rotate-45 rounded-tl-[2px] border-l border-t group-data-[side=top]:hidden",
          loops.length ? "bg-primary" : "bg-popover",
        )}
      />
      {loops.length ? <LoopStrip loops={loops} alone={!purpose} /> : null}
      {purpose ? <PurposeSummary purpose={purpose} /> : null}
    </>
  );
}

function PurposeSummary({ purpose }: { purpose: ThreadPurpose }) {
  return (
    <>
      <div className="flex items-center justify-between text-[11px] text-muted-foreground">
        <span className="font-medium uppercase tracking-wider">Purpose</span>
        <span>
          updated{" "}
          {formatRelativeTime({ timestamp: purpose.updatedAt, now: Date.now() })}
        </span>
      </div>
      <p className="text-sm leading-relaxed text-foreground">{purpose.text}</p>
      <div className="flex items-center gap-3">
        <div className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-primary"
            style={{ width: `${purpose.percent}%` }}
          />
        </div>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {purpose.percent}% done
        </span>
      </div>
    </>
  );
}

// Every thread, Local or Cloud: the purpose on lime and the thread's Cloud Credits on black, split by GPU sessions and
// the commands that used them (David, 2026-11-16 and 2026-11-18, docs/scopes/thread-purpose.md). Asked when the card
// opens; the app server caches it a minute.
const threadCreditsSchema = z.object({
  credits: z.number().nullable(),
  pending: z.boolean(),
  awakeMinutes: z.number(),
  partial: z.boolean(),
  rows: z.array(z.object({ name: z.string(), credits: z.number(), ms: z.number().nullable(), rest: z.literal(true).optional() })),
});

async function loadThreadCredits(threadId: string, signal?: AbortSignal) {
  const response = await fetchWithAppSurface(`/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/credits`, { signal });
  if (!response.ok) throw new Error(`Cloud Credits: ${response.status}`);
  return threadCreditsSchema.parse(await response.json());
}

const updatedText = (purpose: ThreadPurpose) =>
  `updated ${formatRelativeTime({ timestamp: purpose.updatedAt, now: Date.now() }).toLowerCase()}`;

function ClosePurposeButton({
  onClose,
  className,
}: {
  onClose: () => void;
  className?: string;
}) {
  const handleClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    // Hard kill switch: hide the popper wrapper immediately even if effects are paused.
    event.currentTarget
      .closest<HTMLElement>("[data-radix-popper-content-wrapper]")
      ?.style.setProperty("display", "none", "important");
    onClose();
  };
  return (
    <button
      type="button"
      aria-label="Close purpose card"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={handleClick}
      className={cn(
        "-mr-1 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-white/30 transition-colors hover:bg-white/10 hover:text-white/80",
        className,
      )}
    >
      <Icon name="X" className="size-3.5" aria-hidden />
    </button>
  );
}

function ThreadCredits({
  threadId,
  onClose,
}: {
  threadId: string;
  onClose: () => void;
}) {
  const query = useQuery({
    queryKey: ["cloudroom-thread-credits", threadId],
    queryFn: ({ signal }) => loadThreadCredits(threadId, signal),
    staleTime: 60_000,
    retry: false,
  });
  const data = query.data, total = data?.credits ?? null;
  const note = query.isPending ? "Loading…" : !data ? "Couldn't load Cloud Credits." : total === null ? "Not available yet."
    : data.pending ? "Breakdown not ready yet. Usage data arrives every few minutes."
    : data.rows.length === 0 ? `No Cloud Credits used${data.partial ? " in the last 7 days" : ""}.` : null;
  const hasRowsFooter = Boolean(data && total !== null && data.rows.length > 0);
  return (
    <div className="flex min-w-0 flex-1 basis-0 flex-col bg-black p-5 font-mono text-xs">
      <div className="flex items-baseline justify-between">
        <span className="text-[11px] uppercase tracking-wider text-white/45">Cloud Credits</span>
        <span className="text-[26px] leading-none text-primary tabular-nums">{total === null ? "—" : Math.round(total).toLocaleString("en-US")}</span>
      </div>
      <div className="my-3.5 border-t border-dashed border-white/15" />
      {note ? <p className="font-sans text-white/50">{note}</p> : (
        <div className="grid grid-cols-[1fr_auto_auto] gap-x-3 gap-y-2">
          {data!.rows.map((row, index) => (
            <div key={row.name} className="contents">
              <span className={cn("truncate", row.rest ? "font-sans text-white/45" : "text-white/85")} title={row.name}>{row.name}</span>
              <span className="text-right text-white/35 tabular-nums">{row.ms === null ? "" : durationToCompactString(row.ms)}</span>
              <span className={cn("min-w-7 text-right tabular-nums", index === 0 ? "text-primary" : "text-white")}>{row.credits.toLocaleString("en-US")}</span>
            </div>
          ))}
        </div>
      )}
      {hasRowsFooter ? (
        <div className="mt-auto flex items-center justify-between gap-3 border-t border-dashed border-white/15 pt-2.5 text-white/45">
          <span>{[data!.awakeMinutes > 0 ? `${durationToCompactString(data!.awakeMinutes * 60_000)} awake` : "", data!.partial ? "last 7 days" : ""].filter(Boolean).join(" · ")}</span>
          <span className="flex items-center gap-2">
            <span>total <span className="text-white">{Math.round(total!).toLocaleString("en-US")}</span></span>
            <ClosePurposeButton onClose={onClose} className="-my-1" />
          </span>
        </div>
      ) : (
        <div className="mt-auto flex justify-end pt-2">
          <ClosePurposeButton onClose={onClose} className="-mb-1" />
        </div>
      )}
    </div>
  );
}

function PurposeCreditsCard({
  purpose,
  loops,
  threadId,
  onClose,
}: SidebarPurposeCard & { threadId: string; onClose: () => void }) {
  return (
    <div className="flex">
      <div className="flex min-w-0 flex-1 basis-0 flex-col gap-3 bg-primary p-5 text-primary-foreground">
        {purpose ? (
          <>
            <div className="text-[11px] font-semibold uppercase tracking-wider opacity-70">Purpose</div>
            <div className="flex items-baseline gap-2.5">
              <span className="font-mono text-[34px] leading-none font-semibold tabular-nums">{purpose.percent}%</span>
              <span className="text-xs font-semibold opacity-70">{purpose.percent >= 100 ? "done" : "done so far"}</span>
            </div>
            <p className="text-sm leading-relaxed font-medium">{purpose.text}</p>
          </>
        ) : null}
        {loops.length ? <LoopChips loops={loops} /> : null}
        {purpose ? <div className="mt-auto pt-2 text-xs opacity-60">{updatedText(purpose)}</div> : null}
      </div>
      <ThreadCredits threadId={threadId} onClose={onClose} />
    </div>
  );
}

export function ThreadPurposeHoverCard({
  children,
  purpose,
  threadId,
}: {
  children: ReactNode;
  purpose: ThreadPurpose | null;
  threadId: string;
}) {
  const loops = useLoopLines(threadId);
  const isPaneHidden = useOptionalPaneContext()?.isHidden ?? false;
  const hasCard = Boolean(purpose || loops.length);
  const canOpen = hasCard && !isPaneHidden;
  const [open, setOpen] = useState(false);
  if (!canOpen && open) setOpen(false);
  if (!hasCard) return children;
  return (
    <HoverCard
      open={canOpen && open}
      onOpenChange={(next) => setOpen(canOpen && next)}
      openDelay={250}
      closeDelay={100}
    >
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      {canOpen ? (
        <HoverCardContent
          align="start"
          sideOffset={8}
          className="w-[660px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl p-0 shadow-xl"
        >
          <PurposeCreditsCard
            purpose={purpose}
            loops={loops}
            threadId={threadId}
            onClose={() => setOpen(false)}
          />
        </HoverCardContent>
      ) : null}
    </HoverCard>
  );
}

interface OpenSidebarPurposeState {
  threadId: string;
  card: SidebarPurposeCard;
  anchorRect: { top: number; left: number; width: number; height: number };
  openedWarm: boolean;
}

const SIDEBAR_PURPOSE_OPEN_DELAY_MS = 1500;
const SIDEBAR_PURPOSE_WARM_MS = 400;
// One shared card for the whole sidebar, so rows mount zero HoverCard/Popper trees.
const openSidebarPurposeAtom = atom<OpenSidebarPurposeState | null>(null);
let sidebarPurposeWarm = false;
let pendingSidebarPurposeThreadId: string | null = null;
let openSidebarPurposeTimer: number | undefined;
let coolSidebarPurposeTimer: number | undefined;

type JotaiStore = ReturnType<typeof useStore>;

// Leaving or scrolling the thread list closes the card and restores the 1.5s delay.
export const closeSidebarPurposeCardAtom = atom(null, (_get, set) => {
  window.clearTimeout(openSidebarPurposeTimer);
  window.clearTimeout(coolSidebarPurposeTimer);
  pendingSidebarPurposeThreadId = null;
  sidebarPurposeWarm = false;
  set(openSidebarPurposeAtom, null);
});

export function enterSidebarPurposeCard(
  store: JotaiStore,
  threadId: string,
  card: SidebarPurposeCard,
  anchor: HTMLElement,
): void {
  window.clearTimeout(openSidebarPurposeTimer);
  window.clearTimeout(coolSidebarPurposeTimer);
  pendingSidebarPurposeThreadId = threadId;
  const show = (openedWarm: boolean) => {
    if (pendingSidebarPurposeThreadId !== threadId || !anchor.isConnected) {
      return;
    }
    const rect = anchor.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    sidebarPurposeWarm = true;
    store.set(openSidebarPurposeAtom, {
      threadId,
      card,
      anchorRect: {
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: rect.height,
      },
      openedWarm,
    });
  };
  if (sidebarPurposeWarm) {
    show(true);
    return;
  }
  openSidebarPurposeTimer = window.setTimeout(
    () => show(false),
    SIDEBAR_PURPOSE_OPEN_DELAY_MS,
  );
}

export function leaveSidebarPurposeCard(
  store: JotaiStore,
  threadId: string,
): void {
  if (pendingSidebarPurposeThreadId === threadId) {
    window.clearTimeout(openSidebarPurposeTimer);
    pendingSidebarPurposeThreadId = null;
  }
  if (store.get(openSidebarPurposeAtom)?.threadId !== threadId) return;
  store.set(openSidebarPurposeAtom, null);
  window.clearTimeout(coolSidebarPurposeTimer);
  coolSidebarPurposeTimer = window.setTimeout(() => {
    if (store.get(openSidebarPurposeAtom) === null) {
      sidebarPurposeWarm = false;
    }
  }, SIDEBAR_PURPOSE_WARM_MS);
}

export function SidebarPurposeHoverCardHost() {
  const active = useAtomValue(openSidebarPurposeAtom);
  const closeCard = useSetAtom(closeSidebarPurposeCardAtom);
  if (!active) return null;
  return (
    <HoverCard
      key={active.threadId}
      open
      closeDelay={0}
      onOpenChange={(next) => {
        if (!next) closeCard();
      }}
    >
      <HoverCardTrigger asChild>
        <span
          aria-hidden
          style={{
            position: "fixed",
            top: active.anchorRect.top,
            left: active.anchorRect.left,
            width: active.anchorRect.width,
            height: active.anchorRect.height,
            pointerEvents: "none",
          }}
        />
      </HoverCardTrigger>
      <HoverCardContent
        side="bottom"
        align="start"
        sideOffset={6}
        className={cn(
          "group pointer-events-none relative w-[var(--radix-hover-card-trigger-width)] max-w-[calc(100vw-2rem)] space-y-2.5 px-3.5 py-3 data-[state=closed]:animate-none!",
          active.openedWarm && "data-[state=open]:animate-none!",
        )}
      >
        <ThreadPurposeCardBody {...active.card} />
      </HoverCardContent>
    </HoverCard>
  );
}
