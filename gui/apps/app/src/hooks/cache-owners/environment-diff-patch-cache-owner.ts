import type { QueryClient } from "@tanstack/react-query";
import type { DiffPatchEntry } from "@cloudroom/server-contract";
import {
  environmentDiffPatchQueryKey,
  environmentDiffPatchQueryKeyPrefix,
} from "../queries/query-keys";
import { HEAVY_PAYLOAD_GC_TIME_MS } from "../queries/query-policies";

export interface PatchQueryIdentity {
  environmentId: string;
  targetKey: string | null;
  targetType: string | null;
}

interface EnvironmentPatchCounters {
  eviction: number;
  freshness: number;
}

interface ClientEnvironmentPatchSlot {
  entryFreshness: Map<string, number>;
  evictionTimer: ReturnType<typeof setTimeout> | null;
  readers: number;
}

// Single generation table for all environments + single per-client WeakMap slot table.
const envGenerationState = {
  byEnvironment: new Map<string, EnvironmentPatchCounters>(),
  globalEvictionEpoch: 0,
};

const clientPatchSlots = new WeakMap<
  QueryClient,
  Map<string, ClientEnvironmentPatchSlot>
>();

function readCounters(environmentId: string): EnvironmentPatchCounters {
  let counters = envGenerationState.byEnvironment.get(environmentId);
  if (!counters) {
    counters = { eviction: 0, freshness: 0 };
    envGenerationState.byEnvironment.set(environmentId, counters);
  }
  return counters;
}

function getOrCreateClientSlot(
  queryClient: QueryClient,
  environmentId: string,
): ClientEnvironmentPatchSlot {
  let byEnv = clientPatchSlots.get(queryClient);
  if (!byEnv) {
    byEnv = new Map();
    clientPatchSlots.set(queryClient, byEnv);
  }
  let slot = byEnv.get(environmentId);
  if (!slot) {
    slot = {
      entryFreshness: new Map(),
      evictionTimer: null,
      readers: 0,
    };
    byEnv.set(environmentId, slot);
  }
  return slot;
}

function maybePruneClientSlot(
  queryClient: QueryClient,
  environmentId: string,
): void {
  const byEnv = clientPatchSlots.get(queryClient);
  const slot = byEnv?.get(environmentId);
  if (
    slot &&
    slot.readers === 0 &&
    slot.evictionTimer === null &&
    slot.entryFreshness.size === 0
  ) {
    byEnv?.delete(environmentId);
  }
}

function encodeEntryKey(identity: PatchQueryIdentity, path: string): string {
  return JSON.stringify([identity.targetType, identity.targetKey, path]);
}

export function getDiffPatchEvictionGeneration(environmentId: string): number {
  return (
    (envGenerationState.byEnvironment.get(environmentId)?.eviction ?? 0) +
    envGenerationState.globalEvictionEpoch
  );
}

export function getDiffPatchFreshnessGeneration(environmentId: string): number {
  return envGenerationState.byEnvironment.get(environmentId)?.freshness ?? 0;
}

export function bumpDiffPatchFreshnessGeneration(environmentId: string): void {
  readCounters(environmentId).freshness += 1;
}

export function bumpDiffPatchEvictionGeneration(environmentId: string): void {
  const counters = readCounters(environmentId);
  counters.eviction += 1;
  counters.freshness += 1;
}

export function bumpAllDiffPatchEvictionGenerations(): void {
  envGenerationState.globalEvictionEpoch += 1;
}

export function isDiffPatchEntryFresh({
  identity,
  path,
  queryClient,
}: {
  identity: PatchQueryIdentity;
  path: string;
  queryClient: QueryClient;
}): boolean {
  const currentGen = getDiffPatchFreshnessGeneration(identity.environmentId);
  const recordedGen = clientPatchSlots
    .get(queryClient)
    ?.get(identity.environmentId)
    ?.entryFreshness.get(encodeEntryKey(identity, path));
  return recordedGen === undefined
    ? currentGen === 0
    : recordedGen === currentGen;
}

export function readDiffPatchEntry({
  identity,
  path,
  queryClient,
}: {
  identity: PatchQueryIdentity;
  path: string;
  queryClient: QueryClient;
}): DiffPatchEntry | undefined {
  return queryClient.getQueryData<DiffPatchEntry>(
    environmentDiffPatchQueryKey(
      identity.environmentId,
      identity.targetType,
      identity.targetKey,
      path,
    ),
  );
}

export function writeDiffPatchEntry({
  entry,
  freshnessGeneration,
  identity,
  queryClient,
}: {
  entry: DiffPatchEntry;
  freshnessGeneration?: number;
  identity: PatchQueryIdentity;
  queryClient: QueryClient;
}): void {
  const resolvedGen =
    freshnessGeneration ??
    getDiffPatchFreshnessGeneration(identity.environmentId);
  const queryKey = environmentDiffPatchQueryKey(
    identity.environmentId,
    identity.targetType,
    identity.targetKey,
    entry.path,
  );
  queryClient
    .getQueryCache()
    .build(queryClient, { gcTime: Number.POSITIVE_INFINITY, queryKey });
  queryClient.setQueryData<DiffPatchEntry>(queryKey, entry);

  const slot = getOrCreateClientSlot(queryClient, identity.environmentId);
  slot.entryFreshness.set(encodeEntryKey(identity, entry.path), resolvedGen);
}

/** Drops one file's cached patch so stale diffs never mask a fresh failure. */
export function removeDiffPatchEntry({
  identity,
  path,
  queryClient,
}: {
  identity: PatchQueryIdentity;
  path: string;
  queryClient: QueryClient;
}): void {
  const slot = clientPatchSlots.get(queryClient)?.get(identity.environmentId);
  slot?.entryFreshness.delete(encodeEntryKey(identity, path));
  maybePruneClientSlot(queryClient, identity.environmentId);

  queryClient.removeQueries({
    exact: true,
    queryKey: environmentDiffPatchQueryKey(
      identity.environmentId,
      identity.targetType,
      identity.targetKey,
      path,
    ),
  });
}

export function pruneDiffPatchEntries({
  identity,
  paths,
  queryClient,
}: {
  identity: PatchQueryIdentity;
  paths: readonly string[];
  queryClient: QueryClient;
}): void {
  const slot = clientPatchSlots.get(queryClient)?.get(identity.environmentId);
  if (!slot || slot.entryFreshness.size === 0) return;

  const keep = new Set(paths);
  for (const encodedKey of Array.from(slot.entryFreshness.keys())) {
    const [targetType, targetKey, path] = JSON.parse(encodedKey) as [
      string | null,
      string | null,
      string,
    ];
    if (
      targetType === identity.targetType &&
      targetKey === identity.targetKey &&
      !keep.has(path)
    ) {
      removeDiffPatchEntry({ identity, path, queryClient });
    }
  }
}

export function retainDiffPatchQueries({
  environmentId,
  queryClient,
}: {
  environmentId: string;
  queryClient: QueryClient;
}): () => void {
  const slot = getOrCreateClientSlot(queryClient, environmentId);
  if (slot.evictionTimer !== null) {
    clearTimeout(slot.evictionTimer);
    slot.evictionTimer = null;
  }
  slot.readers += 1;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    slot.readers -= 1;
    if (slot.readers > 0) return;

    slot.evictionTimer = setTimeout(() => {
      slot.evictionTimer = null;
      if (slot.readers > 0) return;
      slot.entryFreshness.clear();
      maybePruneClientSlot(queryClient, environmentId);
      bumpDiffPatchEvictionGeneration(environmentId);
      queryClient.removeQueries({
        queryKey: environmentDiffPatchQueryKeyPrefix(environmentId),
      });
    }, HEAVY_PAYLOAD_GC_TIME_MS);
  };
}
