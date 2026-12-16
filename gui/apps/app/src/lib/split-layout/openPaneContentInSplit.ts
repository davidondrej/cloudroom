import { splitLayoutAtom } from "./atoms";
import {
  countPanes,
  findPaneByContent,
  MAX_PANES,
  replacePaneContent,
  setFocus,
  splitPane,
} from "./ops";
import type { PaneContent, SplitLayout } from "./types";

type RouteNavigator = (
  route: string,
  options?: { replace?: boolean },
) => void | Promise<void>;

export interface SplitLayoutStore {
  get(atom: typeof splitLayoutAtom): SplitLayout | null;
  set(atom: typeof splitLayoutAtom, value: SplitLayout): void;
}

export interface OpenPaneContentInSplitArgs {
  store: SplitLayoutStore;
  navigate: RouteNavigator;
  content: PaneContent;
  route: string;
  enabled: boolean;
}

function planOpenTransition(
  current: SplitLayout,
  content: PaneContent,
): { layout: SplitLayout; replaceHistory: boolean } {
  const match = findPaneByContent(current.root, content);
  if (match !== null) {
    return {
      layout: setFocus(current, match.paneId),
      replaceHistory: true,
    };
  }
  const layout =
    countPanes(current.root) >= MAX_PANES
      ? replacePaneContent(current, current.focusedPaneId, content)
      : splitPane(current, current.focusedPaneId, "right", content);
  return { layout, replaceHistory: false };
}

export function openPaneContentInSplit(args: OpenPaneContentInSplitArgs): void {
  const activeLayout = args.store.get(splitLayoutAtom);
  if (!args.enabled || activeLayout === null) {
    void args.navigate(args.route);
    return;
  }

  const outcome = planOpenTransition(activeLayout, args.content);
  if (outcome.layout !== activeLayout) {
    args.store.set(splitLayoutAtom, outcome.layout);
  }
  if (outcome.replaceHistory) {
    void args.navigate(args.route, { replace: true });
    return;
  }
  void args.navigate(args.route);
}
