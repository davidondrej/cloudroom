import { createContext, useContext, useEffect, type ReactNode } from "react";
import type {
  PluginThreadActionEntry,
  PluginThreadActionRegistrationInfo,
  PluginThreadActionTarget,
  PluginThreadActionsOptions,
} from "@cloudroom/plugin-sdk";
import type { SlotEnv, TestThreadActionsResolver } from "./types.js";

export const SlotEnvContext = createContext<SlotEnv | null>(null);

export const EMPTY_THREAD_ACTIONS: TestThreadActionsResolver = () => [];
export const EMPTY_THREAD_ACTION_REGISTRATIONS: readonly PluginThreadActionRegistrationInfo[] =
  [];

export function noopRenameEditor(): void {}

export function useSlotEnv(hookName: string): SlotEnv {
  const env = useContext(SlotEnvContext);
  if (env === null) {
    throw new Error(
      `${hookName}() needs the test slot environment — mount the component via renderSlot(...) from @cloudroom/plugin-sdk/testing/app`,
    );
  }
  return env;
}

export function SlotLifecycleGuard({
  children,
  onUnmount,
}: {
  children: ReactNode;
  onUnmount: () => void;
}) {
  useEffect(() => () => onUnmount(), [onUnmount]);
  return children;
}

export function useResolvedThreadActions(
  hookName: string,
  thread: PluginThreadActionTarget,
  options?: PluginThreadActionsOptions,
): readonly PluginThreadActionEntry[] {
  const resolved = useSlotEnv(hookName).threadActions(thread, {
    requestRename: options?.requestRename ?? noopRenameEditor,
  });
  const filterKeys = options?.keys;
  if (filterKeys === undefined) return resolved;
  const filtered: PluginThreadActionEntry[] = [];
  for (const key of filterKeys) {
    const found = resolved.find((entry) => entry.key === key);
    if (found !== undefined) filtered.push(found);
  }
  return filtered;
}
