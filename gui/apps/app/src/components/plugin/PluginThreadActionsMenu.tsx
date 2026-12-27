// Our own thread menu, for plugins that draw the thread list themselves.
import { useStore } from "jotai";
import type {
  PluginThreadActionsContextMenuProps,
  PluginThreadActionsMenuProps,
} from "@cloudroom/plugin-sdk";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import {
  ThreadActionsContextMenu,
  ThreadActionsMenu,
} from "@/components/thread/ThreadActionsMenu";
import { useRouteNavigate } from "@/components/ui/app-route-anchor";
import { useSidebarThreadEntry } from "@/lib/plugins/sidebar";
import { openThreadInSplit } from "@/lib/split/open";

function useMenuThread(threadId: string) {
  const thread = useSidebarThreadEntry(threadId);
  const store = useStore();
  const navigate = useRouteNavigate();
  const isCompact = useIsCompactViewport();
  if (thread === null) return null;
  const { projectId } = thread;
  const onOpenInSplit = isCompact
    ? undefined
    : () =>
        openThreadInSplit({ store, navigate, projectId, threadId, isCompact });
  return { thread, onOpenInSplit };
}

export function PluginThreadActionsMenu({
  thread: { id },
  ...props
}: PluginThreadActionsMenuProps) {
  const known = useMenuThread(id);
  return known && <ThreadActionsMenu {...props} {...known} />;
}

export function PluginThreadActionsContextMenu({
  thread: { id },
  dragging,
  ...props
}: PluginThreadActionsContextMenuProps) {
  const known = useMenuThread(id);
  if (known === null) return props.children;
  return (
    <ThreadActionsContextMenu
      {...props}
      {...known}
      disabled={props.disabled || dragging}
    />
  );
}
