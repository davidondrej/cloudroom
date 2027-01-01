import { useEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ProviderInfo, ThreadListEntry } from "@cloudroom/domain";
import {
  buildChronologicalThreadList,
  getThreadListIndicatorLabel,
  getThreadRoutePath,
  hasThreadListWorkingActivity,
  isProjectlessProjectId,
  resolveThreadListIndicator,
  threadListIndicatorStateForThread,
  type CollapsedChildActivity,
  type ProjectThreadItem,
  type ThreadListIndicatorState,
} from "@cloudroom/client-core";
import { resolveEnvironmentDisplayName, type EnvironmentDisplayProviderLookup } from "@cloudroom/core-ui";
import { CHROME_SECTION_LABEL_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import {
  COARSE_POINTER_ICON_SIZE_CLASS,
  COARSE_POINTER_TEXT_BASE_CLASS,
  COARSE_POINTER_TEXT_SM_CLASS,
} from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { LIST_PRESS_FEEDBACK } from "@cloudroom/shared-ui/motion";
import { macIsOff } from "@/cloud/cloud-mode";
import { ProviderIconMark } from "@/components/settings/ProviderIconMark";
import { SidebarChildToggleChevron } from "@/components/sidebar/SidebarChildToggleChevron";
import {
  SIDEBAR_NEEDS_YOU_CHIP_CLASS,
  SIDEBAR_WORKING_STATUS_COLOR_CLASS,
  getSidebarThreadRowPaddingLeft,
} from "@/components/sidebar/sidebarRowClasses";
import { ThreadStatusGlyph } from "@/components/sidebar/ThreadRow";
import { useThreadCollapse } from "@/components/sidebar/useThreadCollapse";
import { RouteAnchor } from "@/components/ui/app-route-anchor";
import { OverflowFade } from "@/components/ui/overflow-fade";
import { useSystemEnvironmentProviders } from "@/hooks/queries/environment-provider-queries";
import { usePromptDraftInputThreadIds } from "@/hooks/usePromptDraftStorage";
import { useHasFailedVoice } from "@/hooks/useUnsentVoice";
import { getProviderIconInfo } from "@/lib/display/provider-icons";
import { findEnvironmentDisplayProvider, getEnvironmentDisplayIconName } from "@/lib/display/workspaces";
import { getThreadDisplayTitle } from "@/lib/threads/threads";
import { formatRelativeTime } from "@/lib/threads/time";

export const MOBILE_RECENT_ROW_HEIGHT_PX = 60;
export const MOBILE_RECENT_LABEL_HEIGHT_PX = 24;

const ROW_HEIGHT = "h-15";
const SEARCH_RECENT_CAP = 12;

export interface MobileRecentThreadRow {
  thread: ThreadListEntry;
  depth: number;
  childActivity: CollapsedChildActivity;
  hasUnsubmittedDraft: boolean;
  hasChildren: boolean;
  isCollapsed: boolean;
}

const byLatestAttention = (a: ThreadListEntry, b: ThreadListEntry) =>
  b.latestAttentionAt - a.latestAttentionAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id);

function appendRows(
  items: readonly ProjectThreadItem[],
  collapsedIds: ReadonlySet<string>,
  draftIds: ReadonlySet<string>,
  out: MobileRecentThreadRow[],
) {
  for (const item of items) {
    if (item.kind !== "thread") continue;
    const { node } = item;
    const hasChildren = node.children.length > 0;
    const isCollapsed = hasChildren && collapsedIds.has(node.thread.id);
    out.push({
      thread: node.thread,
      depth: node.depth,
      childActivity: node.stats.childActivity,
      hasUnsubmittedDraft: draftIds.has(node.thread.id),
      hasChildren,
      isCollapsed,
    });
    if (hasChildren && !isCollapsed) appendRows(node.children, collapsedIds, draftIds, out);
  }
}

export function getMobileRecentAncestorIds({ threadId, threads }: { threadId: string; threads: readonly ThreadListEntry[] }): string[] {
  const map = new Map(threads.map((t) => [t.id, t]));
  let node = map.get(threadId);
  if (!node || node.visibility === "hidden") return [];
  const ids: string[] = [];
  for (let limit = map.size; limit > 0 && node?.parentThreadId; limit -= 1) {
    const parent = map.get(node.parentThreadId);
    if (!parent) break;
    ids.push(parent.id);
    node = parent;
  }
  return ids;
}

export function getMobileRecentThreads({
  collapsedThreadIds,
  draftThreadIds,
  threads,
}: {
  collapsedThreadIds: ReadonlySet<string>;
  draftThreadIds: ReadonlySet<string>;
  threads: readonly ThreadListEntry[];
}): MobileRecentThreadRow[] {
  const out: MobileRecentThreadRow[] = [];
  appendRows(buildChronologicalThreadList(threads, byLatestAttention, draftThreadIds), collapsedThreadIds, draftThreadIds, out);
  return out;
}

function formatSubtitle(thread: ThreadListEntry, projectName: string | null, lookup: EnvironmentDisplayProviderLookup): string {
  const envName = resolveEnvironmentDisplayName(
    { name: thread.environmentName, branchName: thread.environmentBranchName, path: thread.environmentPath, environmentProviderId: thread.environmentProviderId },
    lookup,
  );
  const dupProject = envName !== null && projectName !== null && (envName === projectName || envName.startsWith(`${projectName} `));
  return [projectName, dupProject ? null : envName, formatRelativeTime({ timestamp: thread.latestAttentionAt, now: Date.now() })]
    .filter(Boolean)
    .join(" · ");
}

function combineIndicator(
  own: ThreadListIndicatorState,
  child: CollapsedChildActivity,
  hasChildren: boolean,
  collapsed: boolean,
): ThreadListIndicatorState {
  const isWaitingOnSubagents = hasChildren && child.working && !hasThreadListWorkingActivity(own);
  if (!hasChildren || !collapsed) return { ...own, isWaitingOnSubagents };
  return {
    isWaitingOnSubagents,
    hasPendingInteraction: own.hasPendingInteraction || child.pending,
    hasUnsubmittedDraft: own.hasUnsubmittedDraft || child.hasUnsubmittedDraft,
    hasUnreadError: own.hasUnreadError || child.unreadError,
    hasUnreadSuccess: own.hasUnreadSuccess || (child.unread && !child.unreadError),
    isBackgroundAgentActive: own.isBackgroundAgentActive || child.backgroundAgent,
    isBackgroundCommandActive: own.isBackgroundCommandActive || child.backgroundCommand,
    isGoalActive: own.isGoalActive || child.goal,
    queuedWork: own.queuedWork,
    isPlanModeActive: own.isPlanModeActive || child.planMode,
    isRuntimeActive: own.isRuntimeActive || child.runtimeWorking,
    isWorkflowActive: own.isWorkflowActive || child.workflow,
  };
}

function RecentRow({
  highlighted,
  onToggle,
  projectName,
  provider,
  row,
}: {
  highlighted: boolean;
  onToggle: (id: string) => void;
  projectName: string | null;
  provider: ProviderInfo | null;
  row: MobileRecentThreadRow;
}) {
  const { thread, depth, childActivity, hasUnsubmittedDraft, hasChildren, isCollapsed } = row;
  const { providers: envProviders } = useSystemEnvironmentProviders();
  const voiceFailed = useHasFailedVoice(thread.id);
  const title = getThreadDisplayTitle(thread);

  const own: ThreadListIndicatorState = {
    ...threadListIndicatorStateForThread(thread, hasUnsubmittedDraft),
    ...(voiceFailed ? { queuedWork: "failed" } : {}),
  };
  const indicator = combineIndicator(own, childActivity, hasChildren, isCollapsed);
  const needsYou = indicator.hasPendingInteraction;
  const kind = needsYou ? "waiting-for-input" : resolveThreadListIndicator(indicator);
  const label = getThreadListIndicatorLabel(kind);

  const envLookup = findEnvironmentDisplayProvider(envProviders, thread.environmentProviderId);
  const envIcon = getEnvironmentDisplayIconName(envLookup);
  const Glyph = getProviderIconInfo("agent", thread.providerId, provider)?.icon;

  return (
    <li className={cn("relative rounded-md", needsYou ? "bg-attention/10" : highlighted && "bg-surface-selected")}>
      <RouteAnchor
        href={getThreadRoutePath({ projectId: thread.projectId, threadId: thread.id })}
        aria-label={`Open ${title}${label ? ` — ${label}` : ""}`}
        className={cn("absolute inset-0 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", LIST_PRESS_FEEDBACK)}
      />
      <div
        style={{ paddingLeft: getSidebarThreadRowPaddingLeft(depth) }}
        className={cn("pointer-events-none relative flex items-center gap-2.5 pr-2 text-foreground", ROW_HEIGHT, macIsOff() && thread.executionTarget !== "cloud" && "opacity-50")}
      >
        <span data-launch-icon="" className={cn("flex size-7 shrink-0 items-center justify-center rounded-md border border-foreground/10 bg-surface-raised", depth > 0 && "opacity-60")}>
          {!Glyph ? null : provider ? <ProviderIconMark provider={provider} icon={Glyph} className="size-4" /> : <Glyph className="size-4" />}
        </span>

        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="flex min-w-0 items-center">
            <span className={cn("min-w-0 truncate font-medium", COARSE_POINTER_TEXT_BASE_CLASS)}>{title}</span>
            {hasChildren ? (
              <SidebarChildToggleChevron
                className="-my-3 size-11 [&_[data-icon-root]]:size-4"
                isCollapsed={isCollapsed}
                expandLabel={`Show threads under ${title}`}
                collapseLabel={`Hide threads under ${title}`}
                onToggle={() => onToggle(thread.id)}
              />
            ) : null}
          </span>
          <span className={cn("flex min-w-0 items-center gap-1.5 leading-4 text-muted-foreground", COARSE_POINTER_TEXT_SM_CLASS)}>
            {envIcon ? <Icon name={envIcon} className="size-3.5 shrink-0" aria-hidden="true" /> : null}
            <span className="min-w-0 truncate">{formatSubtitle(thread, projectName, envLookup)}</span>
          </span>
        </span>

        {needsYou ? (
          <span role="img" aria-label={label ?? undefined} className={cn("shrink-0", SIDEBAR_NEEDS_YOU_CHIP_CLASS)}>
            Needs you
          </span>
        ) : kind !== "none" ? (
          <span className="flex size-6 shrink-0 items-center justify-center">
            <ThreadStatusGlyph {...indicator} />
          </span>
        ) : null}
      </div>
    </li>
  );
}

/** Full-screen phone search sheet; sets body[data-phone-search] so compact home hides its composer. */
function SearchSheet({
  allRows,
  topRows,
  projectNamesById,
  renderRow,
  onClose,
}: {
  allRows: readonly MobileRecentThreadRow[];
  topRows: readonly MobileRecentThreadRow[];
  projectNamesById: ReadonlyMap<string, string>;
  renderRow: (row: MobileRecentThreadRow) => ReactNode;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  useEffect(() => {
    const appRoot = document.getElementById("root");
    document.body.dataset.phoneSearch = "";
    if (appRoot) appRoot.inert = true;
    return () => {
      delete document.body.dataset.phoneSearch;
      if (appRoot) appRoot.inert = false;
      document.querySelector<HTMLElement>('button[aria-label="Search threads"]')?.focus({ preventScroll: true });
    };
  }, []);

  const term = query.trim().toLowerCase();
  const matches = term
    ? allRows.filter((r) => `${getThreadDisplayTitle(r.thread)} ${projectNamesById.get(r.thread.projectId) ?? ""}`.toLowerCase().includes(term))
    : topRows.slice(0, SEARCH_RECENT_CAP);

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Search threads"
      onKeyDown={(e) => e.key === "Escape" && onClose()}
      className="fixed inset-x-0 top-0 z-[60] flex h-(--room-shell-height) flex-col bg-background pt-[env(safe-area-inset-top)] duration-150 animate-in fade-in slide-in-from-top-4 motion-reduce:animate-none md:hidden"
    >
      <div className="flex items-center gap-3 px-4 pb-2 pt-2">
        <div className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-full bg-surface-raised px-3">
          <Icon name="Search" className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <input
            autoFocus
            type="search"
            enterKeyHint="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search threads"
            aria-label="Search threads"
            className="min-w-0 flex-1 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
        <button type="button" onClick={onClose} className="shrink-0 text-base font-medium text-primary-text">
          Cancel
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-[var(--room-safe-area-bottom,env(safe-area-inset-bottom))]">
        <h2 className={cn(CHROME_SECTION_LABEL_CLASS, "px-2 pb-1 pt-3")}>{term ? "Results" : "Recent"}</h2>
        {matches.length > 0 ? <ul className="space-y-px">{matches.map(renderRow)}</ul> : <p className="px-2 py-6 text-sm text-muted-foreground">No threads match.</p>}
      </div>
    </div>,
    document.body,
  );
}

export function RootComposeMobileRecents({
  highlightedThreadId,
  isSearchOpen = false,
  onCloseSearch,
  projectNamesById,
  providersById,
  showCreatingRow,
  threads,
}: {
  highlightedThreadId: string | null;
  isSearchOpen?: boolean;
  onCloseSearch?: () => void;
  projectNamesById: ReadonlyMap<string, string>;
  providersById: ReadonlyMap<string, ProviderInfo>;
  showCreatingRow: boolean;
  threads: readonly ThreadListEntry[];
}) {
  const { collapsedThreadIds, expandThreads, toggleThreadCollapsed } = useThreadCollapse(threads);
  const draftThreadIds = usePromptDraftInputThreadIds(threads);

  useEffect(() => {
    if (highlightedThreadId) expandThreads(getMobileRecentAncestorIds({ threadId: highlightedThreadId, threads }));
  }, [expandThreads, highlightedThreadId, threads]);

  const rows = useMemo(() => getMobileRecentThreads({ collapsedThreadIds, draftThreadIds, threads }), [collapsedThreadIds, draftThreadIds, threads]);
  const searchRows = useMemo(
    () =>
      isSearchOpen
        ? {
            top: getMobileRecentThreads({ collapsedThreadIds: new Set(threads.map((t) => t.id)), draftThreadIds, threads }),
            all: getMobileRecentThreads({ collapsedThreadIds: new Set(), draftThreadIds, threads }),
          }
        : { top: [], all: [] },
    [draftThreadIds, isSearchOpen, threads],
  );

  const renderRow = (row: MobileRecentThreadRow, onToggle = toggleThreadCollapsed) => (
    <RecentRow
      key={row.thread.id}
      row={row}
      highlighted={row.thread.id === highlightedThreadId}
      onToggle={onToggle}
      provider={providersById.get(row.thread.providerId) ?? null}
      projectName={isProjectlessProjectId(row.thread.projectId) ? null : (projectNamesById.get(row.thread.projectId) ?? null)}
    />
  );

  return (
    <>
      {showCreatingRow || rows.length > 0 ? (
        <section data-root-compose-mobile-recents="" aria-labelledby="root-compose-mobile-recents" className="md:hidden">
          <div data-wallpaper-clear="" className="sticky top-0 z-10 mb-1 bg-background px-2">
            <h2 id="root-compose-mobile-recents" className={CHROME_SECTION_LABEL_CLASS}>Recent</h2>
            <OverflowFade placement="below" tone="background" size="sm" />
          </div>
          {showCreatingRow ? (
            <div role="status" className={cn("flex items-center gap-2.5 rounded-md px-2 text-sm text-muted-foreground", ROW_HEIGHT)}>
              <span className="min-w-0 flex-1 truncate">Creating thread</span>
              <span className="flex size-6 shrink-0 items-center justify-center">
                <Icon name="Loading" className={cn("shrink-0 animate-spin", SIDEBAR_WORKING_STATUS_COLOR_CLASS, COARSE_POINTER_ICON_SIZE_CLASS)} aria-hidden="true" />
              </span>
            </div>
          ) : null}
          {rows.length > 0 ? <ul className="space-y-px">{rows.map((r) => renderRow(r))}</ul> : null}
        </section>
      ) : null}

      {isSearchOpen && onCloseSearch ? (
        <SearchSheet
          topRows={searchRows.top}
          allRows={searchRows.all}
          projectNamesById={projectNamesById}
          onClose={onCloseSearch}
          renderRow={(row) => renderRow({ ...row, depth: 0, hasChildren: false }, () => {})}
        />
      ) : null}
    </>
  );
}
