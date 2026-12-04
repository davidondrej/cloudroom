import { useEffect, useRef, useState } from "react";
import { useAtomValue } from "jotai";
import { Link } from "react-router";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  ThreadUnarchiveButton,
  useRestoreArchivedThread,
} from "@/components/thread/ThreadUnarchiveButton";
import { OverflowFade } from "@/components/ui/overflow-fade";
import { useArchivedThreads } from "@/hooks/queries/thread-queries";
import { getThreadRoutePath } from "@/lib/route-paths";
import { getThreadDisplayTitle } from "@/lib/thread-title";
import { showSidebarArchivedAtom } from "./sidebarCollapsedAtoms";

function age(timestamp: number): string {
  const minutes = Math.max(1, Math.floor((Date.now() - timestamp) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

/** The footer's "Archived" line. A click opens the latest archived threads under it (docs/scopes/sidebar.md). */
export function SidebarArchived({
  cardOpen,
  onCloseCard,
  onNavigate,
}: {
  /** A footer card (Provider usage, …) is open. It opens above the whole footer, so the list closes for it. */
  cardOpen: boolean;
  onCloseCard: () => void;
  onNavigate: () => void;
}) {
  const show = useAtomValue(showSidebarArchivedAtom);
  const [open, setOpen] = useState(false);
  if (open && cardOpen) setOpen(false);
  const listRef = useRef<HTMLDivElement>(null);
  // Nothing loads until the first open. Top-level threads only: their subagents come back with them.
  const archived = useArchivedThreads(
    { kind: "root" },
    { enabled: show && open },
  );
  const { restore, restoredAt } = useRestoreArchivedThread(onNavigate);
  // By ID: two pages can overlap when a thread is archived between their loads.
  const threads = [
    ...new Map(
      (archived.data?.pages ?? []).flat().map((thread) => [thread.id, thread]),
    ).values(),
  ].filter(
    (thread) => (thread.archivedAt ?? 0) > (restoredAt.get(thread.id) ?? 0),
  );

  /** Loads the next page near the end of the list. After a failed load, only scrolling again retries. */
  const loadMore = (retry = false) => {
    const list = listRef.current;
    if (
      list !== null &&
      archived.hasNextPage &&
      !archived.isFetchingNextPage &&
      (retry || !archived.isFetchNextPageError) &&
      list.scrollHeight - list.scrollTop - list.clientHeight < 80
    ) {
      void archived.fetchNextPage();
    }
  };
  // A list too short to scroll (a very tall window, or rows just restored) loads its next page on its own.
  // Checked after each render: it only reads the list's size, and loads at most one page at a time.
  useEffect(() => {
    if (open) loadMore();
  });
  if (!show) return null;

  return (
    <div className="flex min-h-0 flex-col">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          if (!open) onCloseCard();
          setOpen(!open);
        }}
        className="group/archived -my-1 flex h-5 w-full shrink-0 cursor-pointer items-center gap-2 rounded-sm outline-none ring-sidebar-ring focus-visible:ring-2"
      >
        <span
          aria-hidden="true"
          className="room-sidebar-hairline-start min-w-0 flex-1"
        />
        <span
          className={cn(
            "text-[11px] leading-none transition-colors",
            open
              ? "text-sidebar-foreground"
              : "text-subtle-foreground group-hover/archived:text-sidebar-foreground",
          )}
        >
          Archived
        </span>
        <span
          aria-hidden="true"
          className="room-sidebar-hairline-end min-w-0 flex-1"
        />
      </button>
      {/* 40% of the window, less when it is short: the footer shrinks this list before the threads above it. */}
      <div
        className={cn(
          "relative overflow-hidden transition-[height] duration-200 ease-out motion-reduce:transition-none",
          open ? "h-[calc(var(--room-shell-height,100dvh)*0.4)]" : "h-0",
        )}
        inert={!open}
        onTransitionEnd={() => loadMore()}
      >
        <div
          ref={listRef}
          onScroll={() => loadMore(true)}
          className="absolute inset-x-0 top-1.5 bottom-0 overflow-y-auto overscroll-contain pb-5"
        >
          {threads.map((thread) => (
            <div
              key={thread.id}
              className="room-sidebar-hover-actions-row relative flex h-[var(--room-sidebar-row-height)] w-full items-center gap-2 rounded-md pr-1 pl-2 text-sm text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground max-md:pointer-coarse:h-[var(--room-sidebar-row-height-coarse)]"
            >
              <Link
                to={getThreadRoutePath({
                  projectId: thread.projectId,
                  threadId: thread.id,
                })}
                onClick={onNavigate}
                aria-label={getThreadDisplayTitle(thread)}
                className="absolute inset-0 rounded-md outline-none ring-sidebar-ring ring-inset focus-visible:ring-2"
              />
              <span className="min-w-0 flex-1 truncate">
                {getThreadDisplayTitle(thread)}
              </span>
              {/* Hover swaps the age for Restore in place, so the row never changes size. Phones show both. */}
              <span className="room-sidebar-hover-actions-fade min-w-7 shrink-0 text-right text-xs tabular-nums text-subtle-foreground max-md:pointer-coarse:mr-7">
                {age(thread.archivedAt ?? 0)}
              </span>
              <span
                data-sidebar-hover-actions-mobile="always"
                className="room-sidebar-hover-actions absolute right-1"
              >
                <ThreadUnarchiveButton onUnarchive={() => restore(thread)} />
              </span>
            </div>
          ))}
          {threads.length === 0 && !archived.isPending ? (
            <p className="px-2 py-1 text-xs text-subtle-foreground">
              {archived.isError
                ? "Couldn't load archived threads."
                : "No archived threads."}
            </p>
          ) : null}
        </div>
        <OverflowFade placement="below" tone="sidebar" inset />
      </div>
    </div>
  );
}
