export type SplitSide = "left" | "right" | "top" | "bottom";
export type SplitPath = readonly number[];

export interface ThreadPaneContent {
  kind: "thread";
  projectId: string;
  threadId: string;
}

export interface NewThreadPaneContent {
  kind: "new-thread";
}

export interface PluginPanelPaneContent {
  kind: "plugin-panel";
  pluginId: string;
  panelPath: string;
  subPath: string;
}

export type PaneContent =
  | ThreadPaneContent
  | NewThreadPaneContent
  | PluginPanelPaneContent;

export interface PaneNode {
  type: "pane";
  paneId: string;
  content: PaneContent;
}

export interface SplitNode {
  type: "split";
  dir: "row" | "col";
  sizes: number[];
  children: LayoutNode[];
}

export type LayoutNode = PaneNode | SplitNode;

export interface SplitLayout {
  root: LayoutNode;
  focusedPaneId: string;
}
