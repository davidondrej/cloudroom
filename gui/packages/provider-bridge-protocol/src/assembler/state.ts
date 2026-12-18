import type {
  ClientTurnRequestId,
  ThreadEvent,
  ThreadEventItem,
} from "@cloudroom/domain";
import type { DeltaItemKey } from "../thread-delta.js";

export const MAX_THREAD_STATES = 256;
export const MAX_ID_MAP_ENTRIES = 1024;
export const MAX_SETTLED_ITEM_KEYS = 512;

export interface OpenItemState {
  bbItemId: string;
  key: DeltaItemKey;
  item: ThreadEventItem;
  threadAttached: boolean;
  text: string;
  summaryText: string;
}

export interface PendingProgressState {
  event: ThreadEvent;
  turnScoped: boolean;
}

export type TextDeltaThreadEvent = Extract<
  ThreadEvent,
  {
    type:
      | "item/agentMessage/delta"
      | "item/reasoning/textDelta"
      | "item/reasoning/summaryTextDelta"
      | "item/plan/delta"
      | "item/commandExecution/outputDelta"
      | "item/fileChange/outputDelta";
  }
>;

export interface PendingTextState {
  event: TextDeltaThreadEvent;
  text: string;
}

export interface EventSink {
  push(...newEvents: ThreadEvent[]): void;
}

export interface ThreadAssemblyState {
  currentTurnId: string | undefined;
  lastTurnId: string | undefined;
  pendingAccepted: ClientTurnRequestId[];
  openItemsByKey: Map<string, OpenItemState>;
  commandSnapshotsByKey: Map<string, string>;
  bbItemIdByProviderItemId: Map<string, string>;
  providerItemIdByBbItemId: Map<string, string>;
  bbTurnIdByProviderTurnId: Map<string, string>;
  providerTurnIdByBbTurnId: Map<string, string>;
  settledItemKeys: Set<string>;
  progressLastEmitByKey: Map<string, number>;
  pendingProgressByKey: Map<string, PendingProgressState>;
  textLastEmitByStream: Map<string, number>;
  pendingTextByStream: Map<string, PendingTextState>;
}

export function createThreadAssemblyState(): ThreadAssemblyState {
  return {
    currentTurnId: undefined,
    lastTurnId: undefined,
    pendingAccepted: [],
    openItemsByKey: new Map(),
    commandSnapshotsByKey: new Map(),
    bbItemIdByProviderItemId: new Map(),
    providerItemIdByBbItemId: new Map(),
    bbTurnIdByProviderTurnId: new Map(),
    providerTurnIdByBbTurnId: new Map(),
    settledItemKeys: new Set(),
    progressLastEmitByKey: new Map(),
    pendingProgressByKey: new Map(),
    textLastEmitByStream: new Map(),
    pendingTextByStream: new Map(),
  };
}

export function isThreadBusy(state: ThreadAssemblyState): boolean {
  return (
    state.currentTurnId !== undefined ||
    state.openItemsByKey.size > 0 ||
    state.pendingAccepted.length > 0 ||
    state.pendingTextByStream.size > 0
  );
}

export function trimMapToCap<V>(map: Map<string, V>, cap: number): void {
  if (map.size <= cap) return;
  for (const key of map.keys()) {
    map.delete(key);
    if (map.size <= cap) return;
  }
}

export function trimSetToCap(set: Set<string>, cap: number): void {
  if (set.size <= cap) return;
  for (const value of set.values()) {
    set.delete(value);
    if (set.size <= cap) return;
  }
}

export function asTextDeltaEvent(
  event: ThreadEvent,
): TextDeltaThreadEvent | undefined {
  switch (event.type) {
    case "item/agentMessage/delta":
    case "item/reasoning/textDelta":
    case "item/reasoning/summaryTextDelta":
    case "item/plan/delta":
    case "item/commandExecution/outputDelta":
    case "item/fileChange/outputDelta":
      return event;
    default:
      return undefined;
  }
}
