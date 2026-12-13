import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { WorkingGrid } from "@/components/thread/timeline/TimelineWorkingIndicator";
import type { ProviderInfo, ThreadListEntry } from "@cloudroom/domain";
import { RouteAnchor } from "@/components/ui/app-route-anchor";
import { macIsOff } from "@/cloud/cloud-mode";
import { ThreadStatusGlyph } from "@/components/sidebar/ThreadRow";
import { SidebarChildToggleChevron } from "@/components/sidebar/SidebarChildToggleChevron";
import { getSidebarThreadRowPaddingLeft } from "@/components/sidebar/sidebarRowClasses";
import { SIDEBAR_WORKING_STATUS_COLOR_CLASS } from "@/components/sidebar/sidebarRowClasses";
import { CHROME_SECTION_LABEL_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import {
  COARSE_POINTER_ICON_SIZE_CLASS,
  COARSE_POINTER_TEXT_BASE_CLASS,
  COARSE_POINTER_TEXT_SM_CLASS,
} from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { Icon } from "@cloudroom/shared-ui/icon";
import { LIST_PRESS_FEEDBACK } from "@cloudroom/shared-ui/motion";
import { OverflowFade } from "@/components/ui/overflow-fade";
import { getThreadRoutePath, isProjectlessProjectId } from "@/lib/route-paths";
import {
  getThreadListIndicatorLabel,
  resolveThreadListIndicator,
  threadListIndicatorStateForThread,
  buildChronologicalThreadList,
  type CollapsedChildActivity,
  type ProjectThreadItem,
  type ThreadListIndicatorState,
} from "@cloudroom/client-core";
import { getThreadDisplayTitle } from "@/lib/thread-title";
import { formatRelativeTime } from "@/lib/relative-time";
import {
  findEnvironmentDisplayProvider,
  getEnvironmentDisplayIconName,
} from "@/lib/environment-workspace-display";
import { useSystemEnvironmentProviders } from "@/hooks/queries/environment-provider-queries";
import {
  resolveEnvironmentDisplayName,
  type EnvironmentDisplayProviderLookup,
} from "@cloudroom/core-ui";
import { getProviderIconInfo } from "@/lib/provider-icon";
import { ProviderIconMark } from "@/components/settings/ProviderIconMark";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { usePromptDraftInputThreadIds } from "@/hooks/usePromptDraftStorage";
import { useThreadCollapse } from "@/components/sidebar/useThreadCollapse";

export const MOBILE_RECENT_ROW_HEIGHT_PX = 60;
export const MOBILE_RECENT_LABEL_HEIGHT_PX = 24;

const MOBILE_RECENT_ROW_HEIGHT_CLASS = "h-15";

type ThreadListEntryComparator = (
  left: ThreadListEntry,
  right: ThreadListEntry,
) => number;

interface GetMobileRecentThreadsArgs {
  collapsedThreadIds: ReadonlySet<string>;
  draftThreadIds: ReadonlySet<string>;
  threads: readonly ThreadListEntry[];
}

interface MobileRecentThreadRowProps {
  highlighted: boolean;
  onToggleCollapsed: (threadId: string) => void;
  projectName: string | null;
  provider: ProviderInfo | null;
  row: MobileRecentThreadRow;
}

function repeatsProjectName(
  workspaceName: string,
  projectName: string | null,
): boolean {
  return (
    projectName !== null &&
    (workspaceName === projectName ||
      workspaceName.startsWith(`${projectName} `))
  );
}

function getMobileRecentThreadMetadata({
  environmentProviderLookup,
  projectName,
  thread,
}: {
  environmentProviderLookup: EnvironmentDisplayProviderLookup;
  projectName: string | null;
  thread: ThreadListEntry;
}): string {
  const workspaceName = resolveEnvironmentDisplayName(
    {
      name: thread.environmentName,
      branchName: thread.environmentBranchName,
      path: thread.environmentPath,
      environmentProviderId: thread.environmentProviderId,
    },
    environmentProviderLookup,
  );
  return [
    projectName,
    workspaceName !== null && repeatsProjectName(workspaceName, projectName)
      ? null
      : workspaceName,
    formatRelativeTime({
      timestamp: thread.latestAttentionAt,
      now: Date.now(),
    }),
  ]
    .filter((part): part is string => part !== null && part.length > 0)
    .join(" \u00b7 ");
}

interface RootComposeMobileRecentsProps {
  highlightedThreadId: string | null;
  /** The phone's search sheet is open (the header's search button, in RootComposeView). */
  isSearchOpen?: boolean;
  onCloseSearch?: () => void;
  projectNamesById: ReadonlyMap<string, string>;
  providersById: ReadonlyMap<string, ProviderInfo>;
  showCreatingRow: boolean;
  threads: readonly ThreadListEntry[];
}

const compareMobileRecentThreads: ThreadListEntryComparator = (left, right) => {
  const latestAttentionAtDelta =
    right.latestAttentionAt - left.latestAttentionAt;
  if (latestAttentionAtDelta !== 0) {
    return latestAttentionAtDelta;
  }

  const createdAtDelta = right.createdAt - left.createdAt;
  if (createdAtDelta !== 0) {
    return createdAtDelta;
  }

  return left.id.localeCompare(right.id);
};

export interface MobileRecentThreadRow {
  thread: ThreadListEntry;
  depth: number;
  childActivity: CollapsedChildActivity;
  hasUnsubmittedDraft: boolean;
  hasChildren: boolean;
  isCollapsed: boolean;
}

function flattenMobileRecentNodes({
  collapsedThreadIds,
  draftThreadIds,
  items,
  rows,
}: {
  collapsedThreadIds: ReadonlySet<string>;
  draftThreadIds: ReadonlySet<string>;
  items: readonly ProjectThreadItem[];
  rows: MobileRecentThreadRow[];
}): void {
  for (const item of items) {
    if (item.kind !== "thread") continue;
    const { node } = item;
    const hasChildren = node.children.length > 0;
    const isCollapsed = hasChildren && collapsedThreadIds.has(node.thread.id);
    rows.push({
      thread: node.thread,
      depth: node.depth,
      childActivity: node.stats.childActivity,
      hasUnsubmittedDraft: draftThreadIds.has(node.thread.id),
      hasChildren,
      isCollapsed,
    });
    if (hasChildren && !isCollapsed) {
      flattenMobileRecentNodes({
        collapsedThreadIds,
        draftThreadIds,
        items: node.children,
        rows,
      });
    }
  }
}

export function getMobileRecentAncestorIds({
  threadId,
  threads,
}: {
  threadId: string;
  threads: readonly ThreadListEntry[];
}): string[] {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const selected = byId.get(threadId);
  if (selected === undefined || selected.visibility === "hidden") {
    return [];
  }

  const ancestorIds: string[] = [];
  let current: ThreadListEntry | undefined = selected;
  let remainingHops = byId.size;
  while (current !== undefined && remainingHops > 0) {
    const parentThreadId: string | null = current.parentThreadId;
    if (parentThreadId === null) break;
    const parent = byId.get(parentThreadId);
    if (parent === undefined) break;
    ancestorIds.push(parent.id);
    current = parent;
    remainingHops -= 1;
  }
  return ancestorIds;
}

export function getMobileRecentThreads({
  collapsedThreadIds,
  draftThreadIds,
  threads,
}: GetMobileRecentThreadsArgs): MobileRecentThreadRow[] {
  const rows: MobileRecentThreadRow[] = [];
  flattenMobileRecentNodes({
    collapsedThreadIds,
    draftThreadIds,
    items: buildChronologicalThreadList(
      threads,
      compareMobileRecentThreads,
      draftThreadIds,
    ),
    rows,
  });
  return rows;
}

/** A running thread's pill: the lime Working grid. No elapsed time: the list knows when a turn ended, not when the
 *  running one began. Other states (waiting, plan mode, a draft) keep their glyph. */
function RunningPill({ label }: { label: string | null }) {
  return (
    <span
      role="img"
      aria-label={label ?? undefined}
      className="flex shrink-0 items-center rounded-full bg-primary/15 px-2 py-1.5"
    >
      <WorkingGrid lit />
    </span>
  );
}

function MobileRecentThreadRow({
  highlighted,
  onToggleCollapsed,
  projectName,
  provider,
  row,
}: MobileRecentThreadRowProps) {
  const {
    thread,
    depth,
    childActivity,
    hasUnsubmittedDraft,
    hasChildren,
    isCollapsed,
  } = row;
  const touchStartedBeyondLink = useRef(false);
  const { providers: environmentProviders } = useSystemEnvironmentProviders();
  const threadTitle = getThreadDisplayTitle(thread);
  const indicatorState: ThreadListIndicatorState =
    threadListIndicatorStateForThread(thread, hasUnsubmittedDraft);
  const hasHiddenChildren = hasChildren && isCollapsed;
  const trailingIndicatorState: ThreadListIndicatorState = hasHiddenChildren
    ? {
        hasPendingInteraction:
          indicatorState.hasPendingInteraction || childActivity.pending,
        hasUnsubmittedDraft:
          indicatorState.hasUnsubmittedDraft ||
          childActivity.hasUnsubmittedDraft,
        hasUnreadError:
          indicatorState.hasUnreadError || childActivity.unreadError,
        hasUnreadSuccess:
          indicatorState.hasUnreadSuccess ||
          (childActivity.unread && !childActivity.unreadError),
        isBackgroundAgentActive:
          indicatorState.isBackgroundAgentActive ||
          childActivity.backgroundAgent,
        isBackgroundCommandActive:
          indicatorState.isBackgroundCommandActive ||
          childActivity.backgroundCommand,
        isGoalActive: indicatorState.isGoalActive || childActivity.goal,
        queuedWork: indicatorState.queuedWork,
        isPlanModeActive:
          indicatorState.isPlanModeActive || childActivity.planMode,
        isRuntimeActive:
          indicatorState.isRuntimeActive || childActivity.runtimeWorking,
        isWorkflowActive:
          indicatorState.isWorkflowActive || childActivity.workflow,
      }
    : indicatorState;
  const indicatorKind = resolveThreadListIndicator(trailingIndicatorState);
  const indicatorLabel = getThreadListIndicatorLabel(indicatorKind);
  const environmentProviderLookup = findEnvironmentDisplayProvider(
    environmentProviders,
    thread.environmentProviderId,
  );
  const metadataText = getMobileRecentThreadMetadata({
    environmentProviderLookup,
    projectName,
    thread,
  });
  const workspaceIconName = getEnvironmentDisplayIconName(
    environmentProviderLookup,
  );
  const providerIcon = getProviderIconInfo(
    "agent",
    thread.providerId,
    provider,
  );
  const ProviderMark = providerIcon?.icon;
  return (
    <li
      onTouchStart={(event) => {
        const touch = event.touches[0];
        const link = event.currentTarget.querySelector("a");
        touchStartedBeyondLink.current =
          hasChildren &&
          touch !== undefined &&
          link !== null &&
          touch.clientX >= link.getBoundingClientRect().right;
      }}
      className={cn(
        "flex items-center gap-1 rounded-md pr-2",
        MOBILE_RECENT_ROW_HEIGHT_CLASS,
        highlighted && "bg-surface-selected",
      )}
    >
      <RouteAnchor
        href={getThreadRoutePath({
          projectId: thread.projectId,
          threadId: thread.id,
        })}
        aria-label={`Open ${threadTitle}${indicatorLabel ? ` — ${indicatorLabel}` : ""}`}
        onClick={(event) => {
          const ignoreTouchClick = touchStartedBeyondLink.current;
          touchStartedBeyondLink.current = false;
          if (event.detail > 0 && ignoreTouchClick) {
            event.preventDefault();
          }
        }}
        style={{ paddingLeft: getSidebarThreadRowPaddingLeft(depth) }}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-2.5 rounded-md text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          LIST_PRESS_FEEDBACK,
          MOBILE_RECENT_ROW_HEIGHT_CLASS,
          macIsOff() && thread.executionTarget !== "cloud" && "opacity-50",
        )}
      >
        <span
          data-launch-icon=""
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-md border border-border-seam bg-surface-raised",
            depth > 0 && "opacity-60",
          )}
        >
          {ProviderMark === undefined ? null : provider === null ? (
            <ProviderMark className="size-4" />
          ) : (
            <ProviderIconMark
              provider={provider}
              icon={ProviderMark}
              className="size-4"
            />
          )}
        </span>
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                "min-w-0 truncate font-medium",
                COARSE_POINTER_TEXT_BASE_CLASS,
              )}
            >
              {threadTitle}
            </span>
          </span>
          <span
            className={cn(
              "flex min-w-0 items-center gap-1.5 leading-4 text-muted-foreground",
              COARSE_POINTER_TEXT_SM_CLASS,
            )}
            title={metadataText}
          >
            {workspaceIconName ? (
              <Icon
                name={workspaceIconName}
                className="size-3.5 shrink-0"
                aria-hidden="true"
              />
            ) : null}
            <span className="min-w-0 truncate">{metadataText}</span>
          </span>
        </span>
        {indicatorKind === "runtime" ? (
          <RunningPill label={indicatorLabel} />
        ) : indicatorKind !== "none" ? (
          <span className="flex size-6 shrink-0 items-center justify-center">
            <ThreadStatusGlyph {...trailingIndicatorState} />
          </span>
        ) : null}
      </RouteAnchor>
      {hasChildren ? (
        <SidebarChildToggleChevron
          className="size-11 [&_[data-icon-root]]:size-5"
          isCollapsed={isCollapsed}
          expandLabel={`Show threads under ${threadTitle}`}
          collapseLabel={`Hide threads under ${threadTitle}`}
          onToggle={() => onToggleCollapsed(thread.id)}
        />
      ) : null}
    </li>
  );
}

const RECENT_IN_SEARCH = 12;

/** Search as a full-screen sheet: the field focused, recent threads under it, live results as you type. The phone
 *  home's composer hides while it's open (RootComposeCompactHome reads `data-phone-search`). */
function SearchSheet({
  allRows,
  onClose,
  projectNamesById,
  renderRow,
  rows,
}: {
  /** Every thread, sub-threads too: what a query searches. */
  allRows: readonly MobileRecentThreadRow[];
  onClose: () => void;
  projectNamesById: ReadonlyMap<string, string>;
  renderRow: (row: MobileRecentThreadRow) => ReactNode;
  /** Top-level threads: the Recent list before a query. */
  rows: readonly MobileRecentThreadRow[];
}) {
  const [query, setQuery] = useState("");
  useEffect(() => {
    // The app behind it is inert, so Tab stays in the sheet. Closing gives focus back to the header's search button.
    const app = document.getElementById("root");
    document.body.dataset.phoneSearch = "";
    if (app) app.inert = true;
    return () => {
      delete document.body.dataset.phoneSearch;
      if (app) app.inert = false;
      document
        .querySelector<HTMLElement>('button[aria-label="Search threads"]')
        ?.focus({ preventScroll: true });
    };
  }, []);
  const words = query.trim().toLowerCase();
  const results = words
    ? allRows.filter((row) =>
        `${getThreadDisplayTitle(row.thread)} ${projectNamesById.get(row.thread.projectId) ?? ""}`
          .toLowerCase()
          .includes(words),
      )
    : rows.slice(0, RECENT_IN_SEARCH);
  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Search threads"
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
      // The shell's height, which shrinks to the visible area while the keyboard is up (useMobileVisualViewportHeight).
      className="fixed inset-x-0 top-0 z-[60] flex h-(--room-shell-height) flex-col bg-background pt-[env(safe-area-inset-top)] duration-150 animate-in fade-in slide-in-from-top-4 motion-reduce:animate-none md:hidden"
    >
      <div className="flex items-center gap-3 px-4 pb-2 pt-2">
        <div className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-full bg-surface-raised px-3">
          <Icon
            name="Search"
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden
          />
          <input
            autoFocus
            type="search"
            enterKeyHint="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search threads"
            aria-label="Search threads"
            className="min-w-0 flex-1 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
        <button
          type="button"
          onClick={onClose}
          className="shrink-0 text-base font-medium text-primary-text"
        >
          Cancel
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-[var(--room-safe-area-bottom,env(safe-area-inset-bottom))]">
        <h2 className={cn(CHROME_SECTION_LABEL_CLASS, "px-2 pb-1 pt-3")}>
          {words ? "Results" : "Recent"}
        </h2>
        {results.length > 0 ? (
          <ul className="space-y-px">{results.map(renderRow)}</ul>
        ) : (
          <p className="px-2 py-6 text-sm text-muted-foreground">
            No threads match.
          </p>
        )}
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
}: RootComposeMobileRecentsProps) {
  const { collapsedThreadIds, expandThreads, toggleThreadCollapsed } =
    useThreadCollapse(threads);
  const draftThreadIds = usePromptDraftInputThreadIds(threads);
  useEffect(() => {
    if (highlightedThreadId === null) return;
    expandThreads(
      getMobileRecentAncestorIds({ threadId: highlightedThreadId, threads }),
    );
  }, [expandThreads, highlightedThreadId, threads]);
  const recentThreads = useMemo(
    () =>
      getMobileRecentThreads({
        collapsedThreadIds,
        draftThreadIds,
        threads,
      }),
    [collapsedThreadIds, draftThreadIds, threads],
  );
  // Search's Recent list is top-level threads (every thread with sub-threads counts as folded); a query looks at all.
  const searchRows = useMemo(
    () =>
      isSearchOpen
        ? {
            top: getMobileRecentThreads({
              collapsedThreadIds: new Set(threads.map((thread) => thread.id)),
              draftThreadIds,
              threads,
            }),
            all: getMobileRecentThreads({
              collapsedThreadIds: new Set(),
              draftThreadIds,
              threads,
            }),
          }
        : { top: [], all: [] },
    [draftThreadIds, isSearchOpen, threads],
  );
  const renderRow = (
    row: MobileRecentThreadRow,
    onToggleCollapsed = toggleThreadCollapsed,
  ) => (
    <MobileRecentThreadRow
      key={row.thread.id}
      highlighted={row.thread.id === highlightedThreadId}
      onToggleCollapsed={onToggleCollapsed}
      provider={providersById.get(row.thread.providerId) ?? null}
      projectName={
        isProjectlessProjectId(row.thread.projectId)
          ? null
          : (projectNamesById.get(row.thread.projectId) ?? null)
      }
      row={row}
    />
  );
  const searchSheet =
    isSearchOpen && onCloseSearch ? (
      <SearchSheet
        rows={searchRows.top}
        allRows={searchRows.all}
        projectNamesById={projectNamesById}
        renderRow={(row) =>
          renderRow({ ...row, depth: 0, hasChildren: false }, () => undefined)
        }
        onClose={onCloseSearch}
      />
    ) : null;

  return (
    <>
      {showCreatingRow || recentThreads.length > 0 ? (
        <section
          data-root-compose-mobile-recents=""
          aria-labelledby="root-compose-mobile-recents"
          className="md:hidden"
        >
          <div
            data-wallpaper-clear=""
            className="sticky top-0 z-10 mb-1 bg-background px-2"
          >
            <h2
              id="root-compose-mobile-recents"
              className={CHROME_SECTION_LABEL_CLASS}
            >
              Recent
            </h2>
            <OverflowFade placement="below" tone="background" size="sm" />
          </div>
          {showCreatingRow ? (
            <div
              role="status"
              className={cn(
                "flex items-center gap-2.5 rounded-md px-2 text-sm text-muted-foreground",
                MOBILE_RECENT_ROW_HEIGHT_CLASS,
              )}
            >
              <span className="min-w-0 flex-1 truncate">Creating thread</span>
              <span className="flex size-6 shrink-0 items-center justify-center">
                <Icon
                  name="Loading"
                  className={cn(
                    "shrink-0 animate-spin",
                    SIDEBAR_WORKING_STATUS_COLOR_CLASS,
                    COARSE_POINTER_ICON_SIZE_CLASS,
                  )}
                  aria-hidden="true"
                />
              </span>
            </div>
          ) : null}
          {recentThreads.length > 0 ? (
            <ul className="space-y-px">
              {recentThreads.map((row) => renderRow(row))}
            </ul>
          ) : null}
        </section>
      ) : null}
      {searchSheet}
    </>
  );
}
