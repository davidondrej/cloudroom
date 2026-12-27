// What plugins add to the thread menu (`experimental_threadAction`).
import { useEffect, useLayoutEffect, useMemo } from "react";
import { atom, useAtomValue, useSetAtom } from "jotai";
import type {
  PluginThreadActionEntry,
  PluginThreadActionItemInput,
  PluginThreadActionTarget,
  PluginThreadActionsMenuProps,
  PluginThreadActionsOptions,
} from "@cloudroom/plugin-sdk";
import { isThreadRead } from "@cloudroom/client-core";
import type { Thread } from "@cloudroom/domain";
import { useThreadActions } from "@/components/thread/ThreadActionsProvider";
import { appToast } from "@/components/ui/app-toast";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useRoomNavigate, useSdk } from "@/lib/plugins/sdk-hooks";
import { useSidebarThreadEntry } from "@/lib/plugins/sidebar";
import {
  usePluginSlots,
  type PluginThreadActionSlot,
} from "@/lib/plugins/slots";
import { PluginSlotMount } from "./PluginSlotMount";
import {
  createPluginRemountKey,
  formatPluginError,
} from "./plugin-runtime-helpers";
import {
  getActiveThreadPanelOpener,
  PluginThreadPanelNavigationProvider,
  type PluginThreadPanelOpenHandler,
} from "./plugin-thread-panel-navigation";

type ItemInput = Omit<PluginThreadActionItemInput<unknown>, "thread">;

/** One entry per thread menu or row of actions on screen, open or not. */
const shownThreadIdsAtom = atom<readonly string[]>([]);
/** What each registration's item gets besides the thread. */
const itemInputsAtom = atom<ReadonlyMap<PluginThreadActionSlot, ItemInput>>(
  new Map(),
);

/** Lets plugins load what their items need for this thread, before its menu opens. */
export function useShowsThreadMenu(threadId: string): void {
  const setIds = useSetAtom(shownThreadIdsAtom);
  useEffect(() => {
    setIds((ids) => [...ids, threadId]);
    return () =>
      setIds((ids) => {
        const index = ids.indexOf(threadId);
        return ids.filter((_, at) => at !== index);
      });
  }, [setIds, threadId]);
}

const openInFocusedThread: PluginThreadPanelOpenHandler = (options) =>
  getActiveThreadPanelOpener()?.(options) ?? false;

/** Calls every registration's useData, once for the whole app. */
export function PluginThreadActionInputs() {
  const { threadActions } = usePluginSlots();
  const shownIds = useAtomValue(shownThreadIdsAtom);
  const ids = useDebouncedValue([...new Set(shownIds)].sort().join(), 32);
  const threadIds = useMemo(() => (ids === "" ? [] : ids.split(",")), [ids]);
  return (
    <PluginThreadPanelNavigationProvider openThreadPanel={openInFocusedThread}>
      {threadActions.map((slot) => (
        <PluginSlotMount
          key={createPluginRemountKey(slot)}
          pluginId={slot.pluginId}
          slotKind="threadAction"
          slotId={slot.id}
          crashFallback={null}
        >
          <ThreadActionInput slot={slot} threadIds={threadIds} />
        </PluginSlotMount>
      ))}
    </PluginThreadPanelNavigationProvider>
  );
}

function ThreadActionInput({
  slot,
  threadIds,
}: {
  slot: PluginThreadActionSlot;
  threadIds: readonly string[];
}) {
  "use no memo"; // The plugin's own hook. A slot never changes it.
  const setInputs = useSetAtom(itemInputsAtom);
  const sdk = useSdk();
  const navigate = useRoomNavigate();
  const data = slot.useData?.({ threadIds });
  useLayoutEffect(() => {
    setInputs((inputs) => new Map(inputs).set(slot, { data, navigate, sdk }));
  }, [data, navigate, sdk, setInputs, slot]);
  useLayoutEffect(
    () => () =>
      setInputs(
        (inputs) => new Map([...inputs].filter(([key]) => key !== slot)),
      ),
    [setInputs, slot],
  );
  return null;
}

function useThreadActionSlots(): readonly PluginThreadActionSlot[] {
  const { threadActions } = usePluginSlots();
  return useMemo(
    () =>
      [...threadActions].sort(
        (a, b) =>
          a.group.localeCompare(b.group) ||
          (a.order ?? Infinity) - (b.order ?? Infinity) ||
          0,
      ),
    [threadActions],
  );
}

const slotKey = (slot: PluginThreadActionSlot) => `${slot.pluginId}/${slot.id}`;

export function usePluginThreadActionRegistrations() {
  const slots = useThreadActionSlots();
  return useMemo(
    () =>
      slots.map((slot) => ({
        key: slotKey(slot),
        pluginId: slot.pluginId,
        title: slot.title,
        icon: slot.icon,
      })),
    [slots],
  );
}

export function toThreadActionTarget(thread: Thread): PluginThreadActionTarget {
  return {
    id: thread.id,
    projectId: thread.projectId,
    parentThreadId: thread.parentThreadId,
    archivedAt: thread.archivedAt,
    pinnedAt: thread.pinnedAt,
    sectionId: thread.sectionId,
    isUnread: !isThreadRead(thread),
    status: thread.status,
    environment:
      thread.environmentId === null
        ? null
        : { id: thread.environmentId, path: null },
  };
}

/** Only what plugins add. Our own actions are in the menu itself. */
export function usePluginThreadActions(
  thread: PluginThreadActionTarget,
  {
    inline = [],
    keys,
    requestRename,
  }: PluginThreadActionsOptions &
    Pick<PluginThreadActionsMenuProps, "inline"> = {},
): readonly PluginThreadActionEntry[] {
  useShowsThreadMenu(thread.id);
  const slots = useThreadActionSlots();
  const inputs = useAtomValue(itemInputsAtom);
  const app = useThreadActions();
  const listEntry = useSidebarThreadEntry(thread.id);
  const target = {
    ...thread,
    environment: thread.environment && {
      id: thread.environment.id,
      path: thread.environment.path ?? listEntry?.environmentPath ?? null,
    },
  };
  const items = slots.flatMap((slot) => {
    const input = inputs.get(slot);
    if (input === undefined) return [];
    const { pluginId, group } = slot;
    const key = slotKey(slot);
    try {
      const action = slot.item({ ...input, thread: target });
      return action === null ? [] : [{ key, pluginId, group, action }];
    } catch (error) {
      console.error(`[plugin] thread action "${key}" failed`, error);
      return [];
    }
  });
  const entries = [
    ...items,
    ...inline.map((item) => ({ ...item, pluginId: "" })),
  ].map((item) => ({
    ...item,
    action: {
      ...item.action,
      run: async (value?: string) => {
        try {
          await item.action.run({
            value,
            requestRename:
              requestRename ??
              (() => listEntry && app.requestRename(listEntry)),
          });
        } catch (error) {
          console.error(`[plugin] thread action "${item.key}" failed`, error);
          appToast.error("Plugin action failed", {
            description: formatPluginError(error),
          });
        }
      },
    },
  }));
  return keys
    ? keys.flatMap((key) => entries.filter((entry) => entry.key === key))
    : entries;
}
