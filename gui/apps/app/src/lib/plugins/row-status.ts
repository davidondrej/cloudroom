import { useSyncExternalStore } from "react";
import type { PluginComposerThreadRowStatus } from "@cloudroom/plugin-sdk";
import { createKeyedListeners } from "@/lib/shell/listeners";

type Status = PluginComposerThreadRowStatus;
type Owner = string | symbol;

/** Per thread, one status per owner. The first owner's status shows. */
const statuses = new Map<string, Map<Owner, Status>>();
const listeners = createKeyedListeners<string>();

export function getPluginThreadRowStatus(threadId: string): Status | null {
  const [first] = statuses.get(threadId)?.values() ?? [];
  return first ?? null;
}

function isSame(a: Status | null, b: Status | null): boolean {
  return a?.icon === b?.icon && a?.label === b?.label && a?.tone === b?.tone;
}

/** Runs a change and tells the thread's listeners only when another status shows. */
function change(threadId: string, apply: () => void): void {
  const before = getPluginThreadRowStatus(threadId);
  apply();
  if (statuses.get(threadId)?.size === 0) statuses.delete(threadId);
  if (!isSame(before, getPluginThreadRowStatus(threadId))) {
    listeners.notify(threadId);
  }
}

export function setPluginThreadRowStatus(
  threadId: string | null,
  pluginId: string,
  status: Status | null,
  owner: Owner = pluginId,
): void {
  if (threadId === null) return;
  const owners = statuses.get(threadId) ?? new Map();
  const current = owners.get(owner) ?? null;
  if (isSame(current, status)) return;
  change(threadId, () => {
    statuses.set(threadId, owners);
    if (status === null) owners.delete(owner);
    else owners.set(owner, status);
  });
}

export function clearPluginThreadRowStatusesByOwner(owner: Owner): void {
  for (const [threadId, owners] of [...statuses]) {
    change(threadId, () => owners.delete(owner));
  }
}

/** The status of the first of these threads that has one, for collapsed groups. */
export function usePluginThreadRowStatusForThreads(
  threads: readonly { id: string }[],
): Status | null {
  return useSyncExternalStore(
    (listener) => {
      const stops = threads.map(({ id }) => listeners.subscribe(id, listener));
      return () => {
        for (const stop of stops) stop();
      };
    },
    () => {
      for (const { id } of threads) {
        const status = getPluginThreadRowStatus(id);
        if (status !== null) return status;
      }
      return null;
    },
    () => null,
  );
}

export function usePluginThreadRowStatus(threadId: string): Status | null {
  return useSyncExternalStore(
    (listener) => listeners.subscribe(threadId, listener),
    () => getPluginThreadRowStatus(threadId),
    () => null,
  );
}

export function resetPluginThreadRowStatusesForTest(): void {
  for (const [threadId, owners] of [...statuses]) {
    change(threadId, () => owners.clear());
  }
}
