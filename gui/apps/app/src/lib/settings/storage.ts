import { atomWithStorage } from "jotai/utils";

// Browser storage can be missing or throw (private mode, blocked cookies, a full quota). Reads then give the
// fallback and writes do nothing. Nothing in this file throws.

export type SyncStorage<T> = {
  getItem: (key: string, initialValue: T) => T;
  setItem: (key: string, newValue: T) => void;
  removeItem: (key: string) => void;
  subscribe?: (
    key: string,
    callback: (value: T) => void,
    initialValue: T,
  ) => (() => void) | undefined;
};

type StoredValueCodec<T> = {
  parse: (storedValue: string | null, initialValue: T) => T;
  serialize: (value: T) => string;
};

type StorageArea = "localStorage" | "sessionStorage";

const PROJECT_KEY_VERSION = "1";

function openStorage(area: StorageArea): Storage | null {
  try {
    return typeof window === "undefined" ? null : (window[area] ?? null);
  } catch {
    return null;
  }
}

function withStorage<T>(
  area: StorageArea,
  operation: (storage: Storage) => T,
  fallback: T,
): T {
  const storage = openStorage(area);
  if (!storage) return fallback;
  try {
    return operation(storage);
  } catch {
    return fallback;
  }
}

const readText = (area: StorageArea, key: string) =>
  withStorage(area, (storage) => storage.getItem(key), null);

export const getLocalStorage = (): Storage | null =>
  openStorage("localStorage");

export const withLocalStorage = <T>(
  operation: (storage: Storage) => T,
  fallback: T,
): T => withStorage("localStorage", operation, fallback);

export function createLocalStorageSyncStorage<T>(
  codec: StoredValueCodec<T>,
): SyncStorage<T> {
  return {
    getItem: (key, initialValue) =>
      codec.parse(readText("localStorage", key), initialValue),
    setItem: (key, value) =>
      withLocalStorage(
        (s) => s.setItem(key, codec.serialize(value)),
        undefined,
      ),
    removeItem: (key) => withLocalStorage((s) => s.removeItem(key), undefined),
    // The browser fires `storage` only in the other tabs, so they follow this one.
    subscribe: (key, callback, initialValue) => {
      const storage = getLocalStorage();
      if (!storage) return undefined;
      const onStorage = (event: StorageEvent) => {
        if (event.storageArea === storage && event.key === key) {
          callback(codec.parse(event.newValue, initialValue));
        }
      };
      window.addEventListener("storage", onStorage);
      return () => window.removeEventListener("storage", onStorage);
    },
  };
}

/**
 * Each tab keeps its own value and starts from the last choice made in any tab. No `subscribe`: open tabs must not
 * change each other. `persistInitialValue` pins the starting value to the tab on its first read.
 */
export function createTabScopedStorage<T>(
  codec: StoredValueCodec<T>,
  { persistInitialValue = false }: { persistInitialValue?: boolean } = {},
): SyncStorage<T> {
  const shared = createLocalStorageSyncStorage(codec);
  const pin = (key: string, value: T) =>
    withStorage(
      "sessionStorage",
      (s) => s.setItem(key, codec.serialize(value)),
      undefined,
    );
  return {
    getItem: (key, initialValue) => {
      const own = readText("sessionStorage", key);
      if (own !== null) return codec.parse(own, initialValue);
      const value = shared.getItem(key, initialValue);
      if (persistInitialValue) pin(key, value);
      return value;
    },
    setItem: (key, value) => {
      pin(key, value);
      shared.setItem(key, value);
    },
    removeItem: (key) => {
      withStorage("sessionStorage", (s) => s.removeItem(key), undefined);
      shared.removeItem(key);
    },
  };
}

export const rawStringLocalStorage = createLocalStorageSyncStorage<string>({
  parse: (stored, initialValue) => stored ?? initialValue,
  serialize: (value) => value,
});

export const booleanLocalStorage = createLocalStorageSyncStorage<boolean>({
  parse: (stored, initialValue) =>
    stored === "true" || (stored !== "false" && initialValue),
  serialize: String,
});

export function createJsonLocalStorage<T>(
  isValue?: (value: unknown) => value is T,
): SyncStorage<T> {
  return createLocalStorageSyncStorage<T>({
    parse: (stored, initialValue) => {
      if (stored === null) return initialValue;
      try {
        const value = JSON.parse(stored);
        return !isValue || isValue(value) ? value : initialValue;
      } catch {
        return initialValue;
      }
    },
    serialize: (value) => JSON.stringify(value),
  });
}

export const createLocalStorageEnumStorage = <T extends string>(
  isValue: (value: string) => value is T,
): SyncStorage<T> =>
  createLocalStorageSyncStorage<T>({
    parse: (stored, initialValue) =>
      stored !== null && isValue(stored) ? stored : initialValue,
    serialize: (value) => value,
  });

export function createNullableLocalStorageEnumStorage<T extends string>(
  isValue: (value: string) => value is T,
): SyncStorage<T | null> {
  const storage = createLocalStorageSyncStorage<T | null>({
    parse: (stored, initialValue) =>
      stored !== null && isValue(stored) ? stored : initialValue,
    serialize: String,
  });
  return {
    ...storage,
    setItem: (key, value) =>
      value === null ? storage.removeItem(key) : storage.setItem(key, value),
  };
}

const booleanJsonStorage = createJsonLocalStorage(
  (value): value is boolean => typeof value === "boolean",
);

export const createBooleanPreferenceAtom = (
  storageKey: string,
  defaultValue: boolean,
) =>
  atomWithStorage(storageKey, defaultValue, booleanJsonStorage, {
    getOnInit: true,
  });

export function getProjectScopedStorageKey(
  storageKeyPrefix: string,
  projectId?: string | null,
): string {
  const project = projectId?.trim();
  return project
    ? `${storageKeyPrefix}-${encodeURIComponent(project)}-${PROJECT_KEY_VERSION}`
    : storageKeyPrefix;
}
