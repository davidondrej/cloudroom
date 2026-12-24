import { useEffect, useRef, useState } from "react";
import { useAtomValue } from "jotai";
import { Link } from "react-router";
import { isMentionableHiddenThread } from "@cloudroom/domain";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  ThreadUnarchiveButton,
  useRestoreArchivedThread,
} from "@/components/thread/ThreadUnarchiveButton";
import { OverflowFade } from "@/components/ui/overflow-fade";
import { useArchivedThreads } from "@/hooks/queries/thread-queries";
import { getThreadRoutePath } from "@cloudroom/client-core";
import { getThreadDisplayTitle } from "@/lib/threads/threads";
import { showSidebarArchivedAtom } from "./sidebarCollapsedAtoms";

const DEFAULT_DIRECTOR_ICON_INK =
  "color-mix(in oklab, #a78bfa 65%, var(--foreground))";

/** Small Director icon for archived Director rows. The Director plugin overrides it when the user customizes icon or color. */
export function ArchivedDirectorIcon() {
  return (
    <span
      data-archived-director-icon=""
      className="flex shrink-0 items-center"
      style={{ color: DEFAULT_DIRECTOR_ICON_INK }}
      aria-hidden="true"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={14}
        height={14}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="shrink-0"
      >
        <path d="M12 2.5L13.23 5.8L16.76 5.95L14 8.15L14.94 11.55L12 9.6L9.06 11.55L10 8.15L7.24 5.95L10.77 5.8Z" />
        <path d="m5 14.5 7 3.25 7-3.25" />
        <path d="m5 18.25 7 3.25 7-3.25" />
      </svg>
    </span>
  );
}

/** Local archive date and time for past Director chats, matching Director Logs ("Dec 5, 18:29"). */
export function formatArchivedDirectorDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const day = date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
  const time = date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return `${day}, ${time}`;
}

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
          {threads.map((thread) => {
            const isDirector = isMentionableHiddenThread(thread);
            const title = getThreadDisplayTitle(thread);
            const archivedStamp =
              isDirector && thread.archivedAt !== null
                ? formatArchivedDirectorDateTime(thread.archivedAt)
                : null;
            return (
              <div
                key={thread.id}
                className={cn(
                  "relative flex h-[var(--room-sidebar-row-height)] w-full items-center gap-2 rounded-md pr-1 pl-2 text-sm text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground max-md:pointer-coarse:h-[var(--room-sidebar-row-height-coarse)]",
                  !isDirector && "room-sidebar-hover-actions-row",
                )}
              >
                <Link
                  to={getThreadRoutePath({
                    projectId: thread.projectId,
                    threadId: thread.id,
                  })}
                  onClick={onNavigate}
                  aria-label={archivedStamp ? `${title}, ${archivedStamp}` : title}
                  className="absolute inset-0 rounded-md outline-none ring-sidebar-ring ring-inset focus-visible:ring-2"
                />
                {isDirector ? (
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    <ArchivedDirectorIcon />
                    <span className="shrink-0 truncate">{title}</span>
                    {archivedStamp ? (
                      <span className="min-w-0 truncate text-xs tabular-nums text-subtle-foreground">
                        {archivedStamp}
                      </span>
                    ) : null}
                  </span>
                ) : (
                  <span className="min-w-0 flex-1 truncate">{title}</span>
                )}
                {/* Hover swaps the age for Restore in place, so the row never changes size. Phones show both. Past Director chats stay read-only. */}
                <span
                  className={cn(
                    "min-w-7 shrink-0 text-right text-xs tabular-nums text-subtle-foreground",
                    !isDirector &&
                      "room-sidebar-hover-actions-fade max-md:pointer-coarse:mr-7",
                  )}
                >
                  {age(thread.archivedAt ?? 0)}
                </span>
                {isDirector ? null : (
                  <span
                    data-sidebar-hover-actions-mobile="always"
                    className="room-sidebar-hover-actions absolute right-1"
                  >
                    <ThreadUnarchiveButton onUnarchive={() => restore(thread)} />
                  </span>
                )}
              </div>
            );
          })}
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
