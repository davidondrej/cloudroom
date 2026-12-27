import {
  getUiPreferenceDefault,
  parseUiPreferenceValue,
  type UiPreferenceKey,
  type UiPreferenceValue,
} from "@cloudroom/domain";
import { RoomHttpError } from "@cloudroom/sdk/browser";
import type { UiPreferencesResponse } from "@cloudroom/server-contract";
import {
  hashKey,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { atom, useStore, type WritableAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { useEffect, type SetStateAction } from "react";
import { appToast } from "@/components/ui/app-toast";
import {
  getCachedUiPreferences,
  invalidateCachedUiPreferences,
  setCachedUiPreferences,
} from "@/hooks/cache-owners/ui-preferences-cache-owner";
import { useUiPreferences } from "@/hooks/queries/system-queries";
import { sdk } from "@/lib/net/sdk";
import {
  createLocalStorageSyncStorage,
  withLocalStorage,
} from "@/lib/settings/storage";

type SyncedPreferenceAtom<Key extends UiPreferenceKey> = WritableAtom<
  UiPreferenceValue<Key>,
  [SetStateAction<UiPreferenceValue<Key>>],
  void
>;
type StringPreferenceKey = {
  [Key in UiPreferenceKey]: UiPreferenceValue<Key> extends string ? Key : never;
}[UiPreferenceKey];

interface UiPreferencesSyncContext {
  queryClient: QueryClient;
  store: ReturnType<typeof useStore>;
}

const MAX_WRITE_ATTEMPTS = 2;
// Old names whose values nobody reads any more. They only get cleaned up.
const RETIRED_STORAGE_KEYS: { [Key in UiPreferenceKey]?: string } = {
  "sidebar.manualSectionOrder": "bb.sidebar.folderSectionOrder",
  "sidebar.collapsedThreadSections": "bb.sidebar.collapsedFolders",
  "sidebar.pluginPanelOrder": "bb.sidebar.hiddenPluginPanels",
};

/** How each key takes in the server's values. */
const reconcilers = new Map<
  UiPreferenceKey,
  (response: UiPreferencesResponse | undefined) => void
>();
let context: UiPreferencesSyncContext | null = null;
let failureShown = false;

const isSame = (left: unknown, right: unknown) =>
  hashKey([left]) === hashKey([right]);

function parseValue<Key extends UiPreferenceKey>(key: Key, value: unknown) {
  const parsed = parseUiPreferenceValue(key, value);
  return parsed.success ? parsed.value : undefined;
}

/** The value from before preferences lived on the server. */
const readLegacyLocalUiPreference = <Key extends UiPreferenceKey>(
  key: Key,
): UiPreferenceValue<Key> | undefined =>
  withLocalStorage((storage) => {
    const stored = storage.getItem(`bb.${key}`);
    return stored === null ? undefined : parseValue(key, JSON.parse(stored));
  }, undefined);

const clearLegacyLocalUiPreference = (key: UiPreferenceKey): void =>
  withLocalStorage((storage) => {
    storage.removeItem(`bb.${key}`);
    const retired = RETIRED_STORAGE_KEYS[key];
    if (retired) storage.removeItem(retired);
  }, undefined);

function reportFailure(
  { queryClient }: UiPreferencesSyncContext,
  error: unknown,
) {
  if (!failureShown) {
    failureShown = true;
    appToast.error("Couldn’t sync preferences", {
      description:
        (error instanceof Error && error.message) ||
        "Changes stay on this device.",
    });
  }
  invalidateCachedUiPreferences(queryClient);
}

/** Asks the server itself: a query already on its way may have started before another device saved. */
async function readNewest({ queryClient }: UiPreferencesSyncContext) {
  const newest = await sdk.system.uiPreferences.list();
  setCachedUiPreferences(queryClient, newest);
  // The cache may know even newer values.
  return getCachedUiPreferences(queryClient) ?? newest;
}

/**
 * The one owner of a key. One write at a time. Changes made meanwhile go out together next, applied to the newest server value. Changes whose
 * save failed wait for the next change or for new server values. Server values never overwrite a key that still has something to send.
 */
function createPreference<Key extends UiPreferenceKey>(
  key: Key,
  local: SyncedPreferenceAtom<Key>,
  readLocalCopy: () => UiPreferenceValue<Key> | undefined,
) {
  type Value = UiPreferenceValue<Key>;
  interface Change {
    apply: (base: Value) => Value;
    /** The revision its save failed on. Once the server is past it, another window saved later and wins. */
    failedOn: number;
  }
  let queue: Change[] = [];
  let waiting: Change[] = [];
  /** The server values of the last attempt. The same values never cause another one. */
  let tried: UiPreferencesResponse | undefined;
  let running: Promise<void> | null = null;
  let migrated = false;

  async function send(
    ctx: UiPreferencesSyncContext,
    changes: Change[],
    isMigration: boolean,
  ): Promise<void> {
    tried = getCachedUiPreferences(ctx.queryClient);
    // Maybe only the answer of a failed save got lost, so then the cache is no base to build on.
    const failedBefore = changes.some((c) => c.failedOn < Infinity);
    let known = failedBefore ? undefined : tried;
    for (let attempt = 1; ; attempt += 1) {
      known ??= await readNewest(ctx);
      tried = known;
      const entry = known.preferences[key];
      // An older server doesn't know the key: it stays local. A migration only fills a key nobody saved.
      if (!entry || (isMigration && entry.revision > 0)) return;
      const current = changes.filter((c) => c.failedOn >= entry.revision);
      const value = current.reduce<Value>(
        (base, change) => change.apply(base),
        entry.value,
      );
      if (attempt > MAX_WRITE_ATTEMPTS || isSame(value, entry.value)) return;
      try {
        const saved = await sdk.system.uiPreferences.set({
          key,
          value,
          expectedRevision: entry.revision,
        });
        const newest = getCachedUiPreferences(ctx.queryClient) ?? known;
        setCachedUiPreferences(ctx.queryClient, {
          preferences: {
            ...newest.preferences,
            [key]: { revision: saved.revision, value: saved.value },
          },
        });
        return;
      } catch (error) {
        if (!(error instanceof RoomHttpError && error.status === 409)) {
          for (const change of current) change.failedOn = entry.revision;
          throw error;
        }
        known = undefined;
      }
    }
  }

  async function drain(ctx: UiPreferencesSyncContext, isMigration = false) {
    let failed: boolean;
    do {
      const changes = [...waiting, ...queue];
      waiting = [];
      queue = [];
      failed = false;
      try {
        await send(ctx, changes, isMigration);
      } catch (error) {
        failed = true;
        if (!isMigration) waiting = changes;
        reportFailure(ctx, error);
      }
      isMigration = false;
    } while (queue.length > 0);
    running = null;
    const newest = getCachedUiPreferences(ctx.queryClient);
    // After a failure the user's value stays on screen, unless the server got newer values meanwhile.
    if (failed) reconcile(newest);
    else adopt(ctx, newest);
  }

  function enqueue(update: SetStateAction<Value>, isMigration = false): void {
    if (!context) return;
    const apply = typeof update === "function" ? update : () => update;
    queue.push({ apply, failedOn: Infinity });
    running ??= drain(context, isMigration);
  }

  function adopt(
    { store }: UiPreferencesSyncContext,
    response: UiPreferencesResponse | undefined,
  ): void {
    const entry = response?.preferences[key];
    if (!entry) return;
    if (!isSame(store.get(local), entry.value)) store.set(local, entry.value);
    if (entry.revision > 0) clearLegacyLocalUiPreference(key);
  }

  function reconcile(response: UiPreferencesResponse | undefined): void {
    const entry = response?.preferences[key];
    if (!context || !entry || running) return;
    waiting = waiting.filter((c) => c.failedOn >= entry.revision);
    if (waiting.length > 0) {
      if (response !== tried) running = drain(context);
      return;
    }
    if (entry.revision > 0) return adopt(context, response);
    // Revision 0: never saved on the server, so an older value on this device may move up, once.
    if (migrated) return;
    migrated = true;
    const old = readLocalCopy() ?? readLegacyLocalUiPreference(key);
    if (old === undefined || isSame(old, getUiPreferenceDefault(key))) {
      clearLegacyLocalUiPreference(key);
      return;
    }
    context.store.set(local, old);
    enqueue(old, true);
  }

  return { enqueue, reconcile };
}

/** Shows the local value at once and saves it on the server in the background. */
export function createSyncedPreferenceAtom<Key extends UiPreferenceKey>(
  key: Key,
  /** Also keeps the value as plain text on this device, so it is right at the first paint. */
  cacheKey?: Key extends StringPreferenceKey ? string : never,
): SyncedPreferenceAtom<Key> {
  type Value = UiPreferenceValue<Key>;
  const initialValue = getUiPreferenceDefault(key);
  const local: SyncedPreferenceAtom<Key> = cacheKey
    ? atomWithStorage<Value>(
        cacheKey,
        initialValue,
        createLocalStorageSyncStorage<Value>({
          parse: (stored, fallback) => parseValue(key, stored) ?? fallback,
          serialize: String,
        }),
        { getOnInit: true },
      )
    : atom<Value>(initialValue);
  const { enqueue, reconcile } = createPreference(key, local, () =>
    cacheKey
      ? parseValue(
          key,
          withLocalStorage((storage) => storage.getItem(cacheKey), null),
        )
      : undefined,
  );
  reconcilers.set(key, reconcile);
  // A page that loads later still gets the values that are already here.
  if (context) reconcile(getCachedUiPreferences(context.queryClient));
  return atom(
    (get) => get(local),
    (_get, set, update: SetStateAction<Value>) => {
      set(local, update);
      enqueue(update);
    },
  );
}

/** Connects the synced atoms to the server while the app is open. */
export function UiPreferencesSync() {
  const store = useStore();
  const queryClient = useQueryClient();
  const saved = useUiPreferences().data;

  useEffect(() => {
    context = { store, queryClient };
    return () => {
      context = null;
    };
  }, [store, queryClient]);
  useEffect(() => {
    for (const reconcile of reconcilers.values()) reconcile(saved);
  }, [saved, store, queryClient]);
  return null;
}

/** True once the saved preferences loaded or failed to load, so the sidebar doesn't jump. */
export function useUiPreferencesReady(): boolean {
  const { data, isError } = useUiPreferences();
  return isError || data !== undefined;
}
