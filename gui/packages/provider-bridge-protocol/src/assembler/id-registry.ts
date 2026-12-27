import {
  type DeltaItemKey,
  THREAD_DELTA_KEY_SEPARATOR,
} from "../thread-delta.js";
import {
  MAX_ID_MAP_ENTRIES,
  MAX_SETTLED_ITEM_KEYS,
  type ThreadAssemblyState,
  trimMapToCap,
  trimSetToCap,
} from "./state.js";

export interface IdRegistry {
  mintTurnId(): string;
  mintItemId(): string;
  registerItemId(
    state: ThreadAssemblyState,
    providerItemId: string,
    roomItemId: string,
  ): void;
  lookupItemId(
    state: ThreadAssemblyState,
    providerItemId: string | undefined,
  ): string | undefined;
  mapParentRef(
    state: ThreadAssemblyState,
    parentRef: string | undefined,
  ): string | undefined;
  resolveVouchedTurnId(
    state: ThreadAssemblyState,
    providerTurnId: string,
  ): string;
  rememberSettledKey(state: ThreadAssemblyState, keyStr: string): void;
}

export function itemKeyString(key: DeltaItemKey): string {
  return `${key.providerItemId ?? ""}${THREAD_DELTA_KEY_SEPARATOR}${key.channel ?? ""}${THREAD_DELTA_KEY_SEPARATOR}${key.parentRef ?? ""}`;
}

export function createIdRegistry(entropyPrefix: string): IdRegistry {
  let turnSeq = 0;
  let itemSeq = 0;

  function mintTurnId(): string {
    turnSeq += 1;
    return `${entropyPrefix}-t${turnSeq}`;
  }

  function mintItemId(): string {
    itemSeq += 1;
    return `${entropyPrefix}-i${itemSeq}`;
  }

  function registerItemId(
    state: ThreadAssemblyState,
    providerItemId: string,
    roomItemId: string,
  ): void {
    state.bbItemIdByProviderItemId.set(providerItemId, roomItemId);
    state.providerItemIdByBbItemId.set(roomItemId, providerItemId);
    trimMapToCap(state.bbItemIdByProviderItemId, MAX_ID_MAP_ENTRIES);
    trimMapToCap(state.providerItemIdByBbItemId, MAX_ID_MAP_ENTRIES);
  }

  function lookupItemId(
    state: ThreadAssemblyState,
    providerItemId: string | undefined,
  ): string | undefined {
    return providerItemId === undefined
      ? undefined
      : state.bbItemIdByProviderItemId.get(providerItemId);
  }

  function mapParentRef(
    state: ThreadAssemblyState,
    parentRef: string | undefined,
  ): string | undefined {
    if (parentRef === undefined) return undefined;
    const existing = state.bbItemIdByProviderItemId.get(parentRef);
    if (existing !== undefined) return existing;
    const minted = mintItemId();
    registerItemId(state, parentRef, minted);
    return minted;
  }

  function resolveVouchedTurnId(
    state: ThreadAssemblyState,
    providerTurnId: string,
  ): string {
    const existing = state.bbTurnIdByProviderTurnId.get(providerTurnId);
    if (existing !== undefined) return existing;
    const minted = mintTurnId();
    state.bbTurnIdByProviderTurnId.set(providerTurnId, minted);
    state.providerTurnIdByBbTurnId.set(minted, providerTurnId);
    trimMapToCap(state.bbTurnIdByProviderTurnId, MAX_ID_MAP_ENTRIES);
    trimMapToCap(state.providerTurnIdByBbTurnId, MAX_ID_MAP_ENTRIES);
    return minted;
  }

  function rememberSettledKey(
    state: ThreadAssemblyState,
    keyStr: string,
  ): void {
    state.settledItemKeys.add(keyStr);
    trimSetToCap(state.settledItemKeys, MAX_SETTLED_ITEM_KEYS);
  }

  return {
    mintTurnId,
    mintItemId,
    registerItemId,
    lookupItemId,
    mapParentRef,
    resolveVouchedTurnId,
    rememberSettledKey,
  };
}
