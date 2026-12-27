import { getThreadRoutePath } from "@cloudroom/client-core";
import {
  countPanes,
  findPaneByContent,
  MAX_PANES,
  replacePaneContent,
  setFocus,
  splitPane,
  type PaneContent,
  type SplitLayout,
} from "@/lib/split/layout";
import { splitLayoutAtom } from "@/lib/split/state";

interface OpenTarget {
  store: {
    get: (atom: typeof splitLayoutAtom) => SplitLayout | null;
    set: (atom: typeof splitLayoutAtom, value: SplitLayout) => void;
  };
  navigate: (
    route: string,
    options?: { replace?: boolean },
  ) => void | Promise<void>;
}

/** Focuses the pane that already shows `content`, or opens it next to the focused pane. */
export function openPaneContentInSplit({
  content,
  enabled,
  navigate,
  route,
  store,
}: OpenTarget & {
  content: PaneContent;
  enabled: boolean;
  route: string;
}): void {
  const layout = enabled ? store.get(splitLayoutAtom) : null;
  if (!layout) return void navigate(route);

  const { focusedPaneId, root } = layout;
  const open = findPaneByContent(root, content);
  let next: SplitLayout;
  if (open) next = setFocus(layout, open.paneId);
  else if (countPanes(root) < MAX_PANES) {
    next = splitPane(layout, focusedPaneId, "right", content);
  } else next = replacePaneContent(layout, focusedPaneId, content);

  if (next !== layout) store.set(splitLayoutAtom, next);
  // Moving the focus is not a new page, so it adds no history entry.
  if (open) void navigate(route, { replace: true });
  else void navigate(route);
}

export function openThreadInSplit({
  isCompact,
  projectId,
  threadId,
  ...target
}: OpenTarget & {
  isCompact: boolean;
  projectId: string;
  threadId: string;
}): void {
  openPaneContentInSplit({
    ...target,
    content: { kind: "thread", projectId, threadId },
    enabled: !isCompact,
    route: getThreadRoutePath({ projectId, threadId }),
  });
}
