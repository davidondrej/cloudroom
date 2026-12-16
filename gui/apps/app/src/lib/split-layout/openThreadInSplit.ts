import { getThreadRoutePath } from "@/lib/route-paths";
import {
  openPaneContentInSplit,
  type SplitLayoutStore,
} from "./openPaneContentInSplit";

export interface OpenThreadInSplitArgs {
  store: SplitLayoutStore;
  navigate: (
    route: string,
    options?: { replace?: boolean },
  ) => void | Promise<void>;
  projectId: string;
  threadId: string;
  isCompact: boolean;
}

export function openThreadInSplit({
  store,
  navigate,
  projectId,
  threadId,
  isCompact,
}: OpenThreadInSplitArgs): void {
  openPaneContentInSplit({
    store,
    navigate,
    content: { kind: "thread", projectId, threadId },
    route: getThreadRoutePath({ projectId, threadId }),
    enabled: !isCompact,
  });
}
