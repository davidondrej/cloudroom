import { RoomHttpError } from "@cloudroom/sdk/browser";
import type { QueryClient } from "@tanstack/react-query";
import {
  threadTabsSchema,
  type ThreadTab,
  type ThreadTabsResponse,
} from "@cloudroom/server-contract";
import {
  areFixedPanelTabsEquivalent,
  type FixedPanelTab,
  type FixedPanelTabsState,
  type PluginPageFixedPanelTab,
} from "@/components/right-panel/store/tab-model";
import { closeSecondaryPanelTabInState } from "@/components/right-panel/store/tab-ops";
import { appToast } from "@/components/ui/app-toast";
import {
  getCachedThreadTabs,
  reloadCachedThreadTabs,
  setCachedThreadTabs,
} from "@/hooks/cache-owners/thread-tabs-cache-owner";
import { sdk } from "@/lib/net/sdk";

// A thread's side panel tabs live on the server, with a revision. Several windows can change them at the same time.

type SavedTab = Exclude<FixedPanelTab, PluginPageFixedPanelTab>;
type AnyTab = FixedPanelTab | ThreadTab;

/** Plugin pages add their own fixed tabs. Side chats are no tabs any more, but old servers still hold some. */
const isSaved = (tab: AnyTab): tab is SavedTab =>
  tab.kind !== "side-chat" && tab.kind !== "plugin-page-fixed";

const byId = (tabs: readonly SavedTab[]) =>
  new Map(tabs.map((tab) => [tab.id, tab]));

export function areThreadTabListsEquivalent(
  left: readonly AnyTab[],
  right: readonly AnyTab[],
): boolean {
  const [mine, theirs] = [left.filter(isSaved), right.filter(isSaved)];
  const isSame = (tab: SavedTab, index: number) => {
    const other = theirs[index];
    return other !== undefined && areFixedPanelTabsEquivalent(tab, other);
  };
  return mine.length === theirs.length && mine.every(isSame);
}

/** Takes over the server's tabs. Whether the panel is open stays this window's choice. */
export function reconcileFixedPanelTabsState(
  current: FixedPanelTabsState,
  serverTabs: readonly ThreadTab[],
): FixedPanelTabsState {
  const local = current.secondary.tabs;
  if (areThreadTabListsEquivalent(local, serverTabs)) return current;

  const tabs = serverTabs.filter(isSaved);
  const savedIds = byId(tabs);
  // Closing one by one lets the panel's own rules pick the next active tab.
  const next = local
    .filter(({ id }) => !savedIds.has(id))
    .reduce(
      (state, { id }) => closeSecondaryPanelTabInState(state, id),
      current,
    );
  const { isOpen } = current.secondary;
  return { ...next, secondary: { ...next.secondary, isOpen, tabs } };
}

/** Applies only what this window changed, so changes from other windows stay. */
function mergeThreadTabChanges(
  serverTabs: readonly ThreadTab[],
  previousTabs: readonly FixedPanelTab[],
  nextTabs: readonly FixedPanelTab[],
): readonly SavedTab[] {
  const previous = previousTabs.filter(isSaved);
  const next = nextTabs.filter(isSaved);
  const before = byId(previous);
  const after = byId(next);
  const merged = serverTabs
    .filter(isSaved)
    .filter((tab) => after.has(tab.id) || !before.has(tab.id))
    .map((tab) => {
      const [old, mine] = [before.get(tab.id), after.get(tab.id)];
      if (!mine || (old && areFixedPanelTabsEquivalent(old, mine))) return tab;
      return mine;
    });
  const find = (id: string) => merged.find((tab) => tab.id === id);

  next.forEach((tab, index) => {
    // A tab that is in `before` but not on the server was closed in another window.
    if (before.has(tab.id) || find(tab.id)) return;
    const following = new Set(next.slice(index + 1).map(({ id }) => id));
    const at = merged.findIndex(({ id }) => following.has(id));
    merged.splice(at === -1 ? merged.length : at, 0, tab);
  });

  const orderIn = (tabs: readonly SavedTab[]) =>
    tabs
      .map(({ id }) => id)
      .filter((id) => before.has(id) && after.has(id) && find(id));
  const newOrder = orderIn(next);
  if (orderIn(previous).every((id, index) => id === newOrder[index])) {
    return merged;
  }

  // The user moved tabs. Tabs only other windows know keep their place.
  const moved = next.flatMap(({ id }) => find(id) ?? []);
  return merged.map((tab) =>
    after.has(tab.id) ? (moved.shift() ?? tab) : tab,
  );
}

interface WriteQueue {
  doneListeners: Set<() => void>;
  hasMigrated: boolean;
  pending: number;
  tail: Promise<void>;
}

/** One queue per thread: a write needs the revision that the write before it returned. */
const queuesByClient = new WeakMap<QueryClient, Map<string, WriteQueue>>();

function getQueue(queryClient: QueryClient, threadId: string): WriteQueue {
  let queues = queuesByClient.get(queryClient);
  if (!queues) queuesByClient.set(queryClient, (queues = new Map()));
  let queue = queues.get(threadId);
  if (!queue) {
    queue = {
      doneListeners: new Set(),
      hasMigrated: false,
      pending: 0,
      tail: Promise.resolve(),
    };
    queues.set(threadId, queue);
  }
  return queue;
}

/** While a write waits, the server's tabs are behind this window's. Don't take them over. */
export const hasPendingThreadTabsWrite = (
  queryClient: QueryClient,
  threadId: string,
): boolean =>
  (queuesByClient.get(queryClient)?.get(threadId)?.pending ?? 0) > 0;

/** Calls back each time a thread's last waiting write is over, also when it failed. */
export function onThreadTabsWritesDone(
  queryClient: QueryClient,
  threadId: string,
  listener: () => void,
): () => void {
  const { doneListeners } = getQueue(queryClient, threadId);
  doneListeners.add(listener);
  return () => void doneListeners.delete(listener);
}

function reportFailure(error: unknown): void {
  // Another window was faster. The reload fixes that without the user.
  if (
    error instanceof RoomHttpError &&
    error.status === 409 &&
    error.code === "thread_tabs_conflict"
  ) {
    return;
  }
  appToast.error("Couldn’t sync tabs", {
    description: error instanceof Error ? error.message : "Please try again.",
  });
}

interface WriteTarget {
  queryClient: QueryClient;
  threadId: string;
}

/** Answers can arrive late. The query guards its cache too, but only once a panel has opened it. */
function keepNewest(
  { queryClient, threadId }: WriteTarget,
  answer: ThreadTabsResponse,
): ThreadTabsResponse {
  const cached = getCachedThreadTabs(queryClient, threadId);
  if (cached && cached.revision > answer.revision) return cached;
  setCachedThreadTabs(queryClient, threadId, answer);
  return answer;
}

/** `change` gets the server's newest tabs when it is its turn. Null means nothing to save. */
function enqueueWrite(
  target: WriteTarget,
  change: (server: ThreadTabsResponse) => readonly SavedTab[] | null,
): void {
  const { queryClient, threadId } = target;
  const queue = getQueue(queryClient, threadId);

  async function write(): Promise<void> {
    try {
      const server =
        getCachedThreadTabs(queryClient, threadId) ??
        keepNewest(target, await sdk.threads.tabs.get({ threadId }));
      const tabs = change(server);
      if (!tabs) return;
      const saved = await sdk.threads.tabs.update({
        expectedRevision: server.revision,
        tabs: threadTabsSchema.parse(tabs),
        threadId,
      });
      keepNewest(target, saved);
    } catch (error) {
      reportFailure(error);
      reloadCachedThreadTabs(queryClient, threadId);
    } finally {
      queue.pending -= 1;
      if (queue.pending === 0) queue.doneListeners.forEach((done) => done());
    }
  }

  queue.pending += 1;
  queue.tail = queue.tail.then(write);
}

export function scheduleThreadTabsPersistence({
  previousTabs,
  tabs,
  ...target
}: WriteTarget & {
  previousTabs: readonly FixedPanelTab[];
  tabs: readonly FixedPanelTab[];
}): void {
  enqueueWrite(target, (server) => {
    // Never saved: the server doesn't know this window's older tabs yet, so send them all.
    const next =
      server.revision === 0
        ? tabs.filter(isSaved)
        : mergeThreadTabChanges(server.tabs, previousTabs, tabs);
    return areThreadTabListsEquivalent(server.tabs, next) ? null : next;
  });
}

/** Moves tabs from before the server kept them. Runs once per thread and session, also when it fails. */
export function scheduleLocalThreadTabsMigration({
  tabs,
  ...target
}: WriteTarget & { tabs: readonly FixedPanelTab[] }): void {
  const queue = getQueue(target.queryClient, target.threadId);
  if (queue.hasMigrated) return;
  queue.hasMigrated = true;
  enqueueWrite(target, (server) =>
    server.revision === 0 ? tabs.filter(isSaved) : null,
  );
}
