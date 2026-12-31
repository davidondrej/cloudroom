import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ThreadConversationOutlineItem,
  TimelineConversationAttachments,
  TimelineConversationRow,
  TimelineRow,
} from "@cloudroom/server-contract";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { parseAgentMessageEnvelope } from "@cloudroom/thread-view";
import { PromptMentionIcon } from "@/components/promptbox/mentions/PromptMentionIcon";
import { PROMPT_MENTION_PILL_CLASS } from "@/components/promptbox/mentions/prompt-mention-display";
import { useThreadTitleDisplayText } from "@/components/thread/ThreadTitleMentions";
import { repoSyncNote } from "@/components/thread/timeline/RepoSyncRow";
import { sandboxResize } from "@/components/thread/timeline/SandboxResizeNotice";
import { useScrollOverflowState } from "@/components/thread/timeline/useScrollOverflowState";
import { useBottomAnchoredScroll } from "@/components/ui/bottom-anchored-scroll-body.js";
import { useThreadConversationOutline } from "@/hooks/queries/thread-queries";

export interface TocItem {
  id: string;
  label: string;
  role: "user" | "assistant";
}

type RoleTab = "user" | "agent";
interface ActivePair {
  agent: string | null;
  user: string | null;
}

const MIN_WIDTH_PX = 896; // 56rem
const NEAR_BOTTOM_PX = 4;
const MIN_USER_ENTRIES = 3;
const RAIL_LIMIT = 20;
const SETTLE_MS = 120;
const MAX_JUMP_PAGES = 1000;
const JUMP_FRAMES = 6;

const rowCache = new WeakMap<TimelineConversationRow, TocItem>();

function attachmentFallback(images: number, files: number): string {
  const total = images + files;
  if (total === 0) return "Message";
  if (total === 1) return images === 1 ? "Image attachment" : "File attachment";
  return `${total} attachments`;
}

function rowToTocItem(row: TimelineConversationRow): TocItem {
  const hit = rowCache.get(row);
  if (hit) return hit;
  const text = row.text.replace(/\s+/g, " ").trim();
  const a: TimelineConversationAttachments | null = row.attachments;
  const label = text || (a ? attachmentFallback(a.webImages + a.localImages, a.localFiles) : "Message");
  const entry: TocItem = { id: row.id, label, role: row.role };
  rowCache.set(row, entry);
  return entry;
}

function splitRoleItems(entries: Iterable<TocItem>) {
  const userItems: TocItem[] = [];
  const agentItems: TocItem[] = [];
  for (const entry of entries) {
    if (entry.role !== "user") agentItems.push(entry);
    else if (sandboxResize(entry.label) === null && repoSyncNote(entry.label) === null) userItems.push(entry);
  }
  return { agentItems, userItems };
}

function mergeById(outline: readonly TocItem[], live: readonly TocItem[]): TocItem[] {
  const liveById = new Map(live.map((e) => [e.id, e]));
  const outlineIds = new Set(outline.map((e) => e.id));
  return [...outline.map((e) => liveById.get(e.id) ?? e), ...live.filter((e) => !outlineIds.has(e.id))];
}

export function selectTocRailItems({ activeId, items }: { activeId: string | null; items: readonly TocItem[] }): readonly TocItem[] {
  if (items.length <= RAIL_LIMIT) return items;
  const last = items.length - 1;
  const indices = new Set<number>();
  for (let i = 0; i < RAIL_LIMIT; i += 1) indices.add(Math.round((i * last) / (RAIL_LIMIT - 1)));

  const activeIdx = activeId === null ? -1 : items.findIndex((e) => e.id === activeId);
  if (activeIdx >= 0 && !indices.has(activeIdx)) {
    let drop: number | null = null;
    let best = Infinity;
    for (const i of indices) {
      if (i !== 0 && i !== last && Math.abs(i - activeIdx) < best) {
        best = Math.abs(i - activeIdx);
        drop = i;
      }
    }
    if (drop !== null) indices.delete(drop);
    indices.add(activeIdx);
  }
  return [...indices].sort((a, b) => a - b).map((i) => items[i]!);
}

function findBoundaryVisibleId(rows: readonly HTMLElement[], top: number, bottom: number, pickLast: boolean): string | null {
  let lo = 0;
  let hi = rows.length - 1;
  let hit: { el: HTMLElement; rect: DOMRect } | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const el = rows[mid]!;
    const rect = el.getBoundingClientRect();
    if (pickLast ? rect.top >= bottom : rect.bottom <= top) {
      if (pickLast) hi = mid - 1;
      else lo = mid + 1;
    } else {
      hit = { el, rect };
      if (pickLast) lo = mid + 1;
      else hi = mid - 1;
    }
  }
  if (!hit || (pickLast ? hit.rect.bottom <= top : hit.rect.top >= bottom)) return null;
  return hit.el.dataset.timelineRowId ?? null;
}

export function findActiveItemIds({
  agentItems,
  scrollElement,
  userItems,
}: {
  agentItems: readonly TocItem[];
  scrollElement: HTMLElement | null;
  userItems: readonly TocItem[];
}): ActivePair {
  if (!scrollElement || (userItems.length === 0 && agentItems.length === 0)) return { agent: null, user: null };
  const { top, bottom } = scrollElement.getBoundingClientRect();
  const nearBottom = scrollElement.scrollHeight - scrollElement.clientHeight - scrollElement.scrollTop <= NEAR_BOTTOM_PX;

  const roles = new Map<string, RoleTab>();
  for (const u of userItems) roles.set(u.id, "user");
  for (const a of agentItems) roles.set(a.id, "agent");

  const userEls: HTMLElement[] = [];
  const agentEls: HTMLElement[] = [];
  scrollElement.querySelectorAll<HTMLElement>("[data-timeline-row-id]").forEach((el) => {
    const r = el.dataset.timelineRowId ? roles.get(el.dataset.timelineRowId) : undefined;
    if (r === "user") userEls.push(el);
    else if (r === "agent") agentEls.push(el);
  });

  return {
    agent: findBoundaryVisibleId(agentEls, top, bottom, nearBottom),
    user: findBoundaryVisibleId(userEls, top, bottom, nearBottom),
  };
}

function findRowDom(scroller: HTMLElement | null, id: string): HTMLElement | null {
  if (!scroller) return null;
  for (const el of scroller.querySelectorAll<HTMLElement>("[data-timeline-row-id]")) {
    if (el.dataset.timelineRowId === id) return el;
  }
  return null;
}

function nextFrame(): Promise<void> {
  return new Promise((r) => (typeof window === "undefined" ? r() : void window.requestAnimationFrame(() => r())));
}

function SenderChip({ threadId, rawTitle }: { threadId: string; rawTitle: string | null }) {
  const display = useThreadTitleDisplayText(rawTitle ?? "Agent");
  return (
    <span className={cn(PROMPT_MENTION_PILL_CLASS, "max-w-32 shrink-0 bg-surface-raised/50 text-foreground")} title={`Thread: ${display}`}>
      <PromptMentionIcon resource={{ kind: "thread", threadId, label: display }} className="size-3 shrink-0 self-center text-muted-foreground" />
      <span className="truncate">{display}</span>
    </span>
  );
}

function OutlineRowText({ item, senderTitles }: { item: TocItem; senderTitles: ReadonlyMap<string, string> }) {
  const env = parseAgentMessageEnvelope(item.label);
  if (!env) return <span className="line-clamp-2">{item.label}</span>;
  return (
    <span className="flex min-w-0 items-start gap-1">
      <SenderChip threadId={env.senderThreadId} rawTitle={senderTitles.get(env.senderThreadId) ?? null} />
      <span className="line-clamp-2 min-w-0">{item.label.slice(env.bodyStart) || "Message"}</span>
    </span>
  );
}

export function ThreadTableOfContents({
  contextBoundarySeq,
  threadId,
  timelineRows,
  hasOlderTimelineRows,
  loadOlderTimelineRows,
  onNavigateToRow,
}: {
  contextBoundarySeq: number | null;
  threadId: string;
  timelineRows: readonly TimelineRow[];
  hasOlderTimelineRows: boolean;
  loadOlderTimelineRows: () => void | Promise<void>;
  onNavigateToRow?: (rowId: string) => void;
}) {
  const scrollerApi = useBottomAnchoredScroll();
  const [rootEl, setRootEl] = useState<HTMLElement | null>(null);
  const [wideEnough, setWideEnough] = useState(false);
  const noResizeObserver = typeof ResizeObserver === "undefined";
  const overlayHost = noResizeObserver ? null : (rootEl?.closest<HTMLElement>("[data-scroll-overlay]") ?? null);
  const visible = noResizeObserver || (overlayHost !== null && wideEnough);

  useEffect(() => {
    if (noResizeObserver || !overlayHost) return;
    const ro = new ResizeObserver(([entry]) => {
      if (!entry) return;
      setWideEnough((entry.contentBoxSize[0]?.inlineSize ?? entry.contentRect.width) >= MIN_WIDTH_PX);
    });
    ro.observe(overlayHost, { box: "content-box" });
    return () => ro.disconnect();
  }, [noResizeObserver, overlayHost]);

  const outlineQuery = useThreadConversationOutline(threadId, { enabled: visible && timelineRows.length > 0 });
  const outlineData = outlineQuery.data;
  const freshOutline: readonly ThreadConversationOutlineItem[] | undefined =
    contextBoundarySeq !== null && (outlineData?.maxSeq ?? -1) < contextBoundarySeq ? undefined : outlineData?.items;

  const senderTitles = useMemo(() => {
    const map = new Map<string, string>(Object.entries(outlineData?.senderTitles ?? {}));
    for (const row of timelineRows) {
      if (row.kind === "conversation" && row.role === "user" && row.senderThreadId && row.sender?.title) {
        map.set(row.senderThreadId, row.sender.title);
      }
    }
    return map;
  }, [outlineData?.senderTitles, timelineRows]);

  const outlineSplit = useMemo(
    () =>
      freshOutline?.length
        ? splitRoleItems(
            freshOutline.map((e) => ({
              id: e.id,
              role: e.role,
              label: e.preview || (e.attachmentSummary ? attachmentFallback(e.attachmentSummary.imageCount, e.attachmentSummary.fileCount) : "Message"),
            })),
          )
        : null,
    [freshOutline],
  );
  const liveSplit = useMemo(
    () => splitRoleItems(timelineRows.filter((r): r is TimelineConversationRow => r.kind === "conversation").map(rowToTocItem)),
    [timelineRows],
  );
  const { agentItems, userItems } = useMemo(
    () =>
      outlineSplit
        ? { agentItems: mergeById(outlineSplit.agentItems, liveSplit.agentItems), userItems: mergeById(outlineSplit.userItems, liveSplit.userItems) }
        : liveSplit,
    [liveSplit, outlineSplit],
  );

  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<RoleTab>("user");
  const [active, setActive] = useState<ActivePair>({ agent: null, user: null });
  const [jumpingId, setJumpingId] = useState<string | null>(null);

  const { aboveOverflow, belowOverflow, bottomSentinelRef, scrollRef, topSentinelRef } = useScrollOverflowState<HTMLDivElement>({
    enabled: open,
    measureOverflow: true,
  });
  const rowRefs = useRef(new Map<string, HTMLElement>());
  const jumpRef = useRef({ hasOlder: hasOlderTimelineRows, loadOlder: loadOlderTimelineRows, busy: false, alive: true });
  useEffect(() => {
    jumpRef.current.hasOlder = hasOlderTimelineRows;
    jumpRef.current.loadOlder = loadOlderTimelineRows;
  }, [hasOlderTimelineRows, loadOlderTimelineRows]);
  useEffect(() => {
    const state = jumpRef.current;
    state.alive = true;
    return () => {
      state.alive = false;
    };
  }, []);

  const hasAgent = agentItems.length > 0;
  const activeTab: RoleTab = tab === "agent" && hasAgent ? "agent" : "user";
  const displayed = activeTab === "user" ? userItems : agentItems;
  const activeId = activeTab === "user" ? active.user : active.agent;
  const railTicks = useMemo(() => selectTocRailItems({ activeId: active.user, items: userItems }), [active.user, userItems]);

  // Debounce viewport spy until scrolling/layout settles (120ms), including when work rows shift conversation rows.
  useEffect(() => {
    if (!visible) return;
    const scroller = scrollerApi?.getScrollElement();
    if (!scroller) return;
    let timer: number | null = null;
    const schedule = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        const next = findActiveItemIds({ agentItems, scrollElement: scroller, userItems });
        setActive((prev) => (prev.user === next.user && prev.agent === next.agent ? prev : next));
      }, SETTLE_MS);
    };
    schedule();
    scroller.addEventListener("scroll", schedule, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    ro?.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", schedule);
      ro?.disconnect();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [agentItems, scrollerApi, userItems, visible]);

  useEffect(() => {
    if (!visible || !open || !activeId) return;
    const box = scrollRef.current;
    const target = rowRefs.current.get(activeId);
    if (!box || !target) return;
    const br = box.getBoundingClientRect();
    const tr = target.getBoundingClientRect();
    if (tr.top < br.top + 8) box.scrollTo({ top: box.scrollTop - (br.top + 8 - tr.top) });
    else if (tr.bottom > br.bottom - 8) box.scrollTo({ top: box.scrollTop + (tr.bottom - (br.bottom - 8)) });
  }, [activeId, open, scrollRef, visible]);

  const jumpToRow = useCallback(
    async (id: string) => {
      const getScroller = () => scrollerApi?.getScrollElement() ?? null;
      const scrollTo = (element: HTMLElement) =>
        scrollerApi?.scrollElementIntoView({ element, options: { block: "start", inline: "nearest" } });
      onNavigateToRow?.(id);

      let node = findRowDom(getScroller(), id);
      if (node) {
        scrollTo(node);
        return;
      }
      if (jumpRef.current.busy) return;
      jumpRef.current.busy = true;
      setJumpingId(id);
      try {
        for (let f = 0; !node && f < JUMP_FRAMES; f += 1) {
          await nextFrame();
          if (!jumpRef.current.alive) return;
          node = findRowDom(getScroller(), id);
        }
        for (let step = 0; !node && jumpRef.current.hasOlder && step < MAX_JUMP_PAGES; step += 1) {
          try {
            await Promise.resolve(jumpRef.current.loadOlder());
          } catch {
            break;
          }
          if (!jumpRef.current.alive) return;
          for (let f = 0; !node && f < JUMP_FRAMES; f += 1) {
            await nextFrame();
            if (!jumpRef.current.alive) return;
            node = findRowDom(getScroller(), id);
          }
        }
        node ??= findRowDom(getScroller(), id);
        if (node) scrollTo(node);
      } finally {
        jumpRef.current.busy = false;
        setJumpingId(null);
      }
    },
    [onNavigateToRow, scrollerApi],
  );

  if (userItems.length < MIN_USER_ENTRIES) return <span ref={setRootEl} aria-hidden className="hidden" />;
  const panelId = `thread-toc-panel-${threadId}`;
  const tabClass = (on: boolean) =>
    cn(
      "flex h-7 flex-1 cursor-pointer items-center justify-center rounded-md text-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
      on ? "bg-state-hover text-foreground" : "text-muted-foreground hover:bg-state-hover",
    );

  return (
    <div
      ref={setRootEl}
      data-thread-toc=""
      className="group/toc relative w-8"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={(e) => {
        if (!e.currentTarget.contains(document.activeElement)) setOpen(false);
      }}
      onFocusCapture={() => setOpen(true)}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setOpen(false);
      }}
    >
      {visible ? (
        <div className="relative">
          <button
            type="button"
            aria-label="Thread table of contents"
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => setOpen(true)}
            className="no-scrollbar flex max-h-[calc(100vh-7rem)] w-8 cursor-pointer flex-col items-center gap-2 overflow-y-auto py-2"
          >
            <span aria-hidden className="flex w-full flex-col items-center gap-2">
              {railTicks.map((tick) => (
                <span
                  key={tick.id}
                  className={cn(
                    "h-[3px] shrink-0 rounded-full transition-[width,background-color] duration-150",
                    tick.id === active.user
                      ? "w-5 bg-foreground/30 group-hover/toc:bg-foreground/70"
                      : "w-3 bg-foreground/5 group-hover/toc:bg-foreground/20",
                  )}
                />
              ))}
            </span>
          </button>

          {open ? (
            <div id={panelId} className="pointer-events-auto absolute right-full top-0 w-[18.25rem] max-w-[calc(100vw-3rem)] pr-1">
              <div className="rounded-lg border border-border bg-popover p-1 shadow-lg">
                <div className="flex items-center gap-1 pb-1">
                  {hasAgent ? (
                    <button type="button" onClick={() => setTab("agent")} aria-pressed={activeTab === "agent"} className={tabClass(activeTab === "agent")}>
                      Agent messages
                    </button>
                  ) : null}
                  <button type="button" onClick={() => setTab("user")} aria-pressed={activeTab === "user"} className={tabClass(activeTab === "user")}>
                    Your messages
                  </button>
                </div>
                <div className="relative isolate">
                  <div ref={scrollRef} className="max-h-64 overflow-y-auto overflow-x-hidden">
                    <div ref={topSentinelRef} aria-hidden className="h-px w-full" />
                    <ul className="flex flex-col">
                      {displayed.map((entry) => {
                        const isActive = entry.id === activeId;
                        const isPending = entry.id === jumpingId;
                        return (
                          <li key={entry.id}>
                            <button
                              ref={(el) => {
                                if (el) rowRefs.current.set(entry.id, el);
                                else rowRefs.current.delete(entry.id);
                              }}
                              type="button"
                              aria-busy={isPending}
                              onClick={() => void jumpToRow(entry.id)}
                              className={cn("flex w-full cursor-pointer rounded-md px-2 py-1.5 text-left transition-colors", isActive ? "bg-state-hover" : "hover:bg-state-hover")}
                            >
                              <span className={cn("text-xs leading-snug", isActive ? "text-foreground" : "text-muted-foreground", isPending && "animate-pulse")}>
                                <OutlineRowText item={entry} senderTitles={senderTitles} />
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                    <div ref={bottomSentinelRef} aria-hidden className="h-px w-full" />
                  </div>
                  {aboveOverflow ? (
                    <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 z-10 h-8 bg-gradient-to-b from-popover/90 via-popover/60 to-transparent" />
                  ) : null}
                  {belowOverflow ? (
                    <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-8 bg-gradient-to-t from-popover/90 via-popover/60 to-transparent" />
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
