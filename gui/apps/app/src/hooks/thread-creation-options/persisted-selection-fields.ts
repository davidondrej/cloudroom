import {
  atom,
  useAtom,
  useStore,
  type SetStateAction,
  type WritableAtom,
} from "jotai";
import { atomWithStorage } from "jotai/utils";
import { atomFamily } from "@/lib/atom-family";
import { useCallback } from "react";
import {
  permissionModeInputSchema,
  reasoningLevelSchema,
  serviceTierSchema,
  type PermissionMode,
  type ReasoningLevel,
  type ServiceTier,
} from "@cloudroom/domain";
import {
  createTabScopedStorage,
  withLocalStorage,
  getProjectScopedStorageKey,
} from "@/lib/settings/storage";

const MODEL_STORAGE_KEY = "room.promptbox.model";
const NEWEST_AT_PICK_STORAGE_KEY = "room.promptbox.newest-at-pick";
const SERVICE_TIER_STORAGE_KEY = "room.promptbox.service-tier";
const REASONING_STORAGE_KEY = "room.promptbox.reasoning";
const PERMISSION_MODE_STORAGE_KEY = "room.promptbox.permission-mode";
const ENVIRONMENT_STORAGE_KEY = "room.promptbox.environment";
const MACHINE_STORAGE_KEY = "room.promptbox.machine";
const PROVIDER_STORAGE_KEY = "room.promptbox.provider";
const PROVIDER_SELECTION_STORAGE_VERSION = "1";

export type StoredServiceTier = "" | ServiceTier;
export type StoredReasoningLevel = "" | ReasoningLevel;
export type StoredPermissionMode = "" | PermissionMode;

interface PersistedSelectionField<T extends string> {
  setValue: (value: T) => void;
  value: T;
}

interface PromptBoxProviderModelReasoningPreference {
  providerId: string;
  model: string;
  reasoningLevel?: ReasoningLevel;
  serviceTier?: ServiceTier;
}

function createStoredSchemaParser<T extends string>(schema: {
  safeParse: (value: string) => { success: true; data: T } | { success: false };
}): (value: string) => "" | T | null {
  return (value) => {
    if (value === "") return "";
    const parsed = schema.safeParse(value);
    return parsed.success ? parsed.data : null;
  };
}

const parseStoredServiceTier = createStoredSchemaParser(serviceTierSchema);
const parseStoredReasoningLevel = createStoredSchemaParser(reasoningLevelSchema);
const parseStoredPermissionMode = createStoredSchemaParser(
  permissionModeInputSchema,
);

const stringSelectionStorage = createTabScopedStorage<string>(
  {
    parse: (value, initialValue) => value ?? initialValue,
    serialize: (value) => value,
  },
  { persistInitialValue: true },
);

const providerIdAtom = atomWithStorage<string>(
  PROVIDER_STORAGE_KEY,
  "",
  stringSelectionStorage,
  { getOnInit: true },
);

function getProviderSelectionStorageKey(
  storageKey: string,
  providerId: string,
): string {
  return `${storageKey}-${encodeURIComponent(providerId.trim())}-${PROVIDER_SELECTION_STORAGE_VERSION}`;
}

function getLegacyProviderSelection(
  providerId: string,
  storageKey: string,
): string | null {
  return withLocalStorage((storage) => {
    if (storage.getItem(PROVIDER_STORAGE_KEY) !== providerId) return null;
    return storage.getItem(storageKey);
  }, null);
}

function createProviderSelectionStorage<T extends string>(
  providerId: string,
  storageKey: string,
  parseValue?: (value: string) => T | null,
) {
  return createTabScopedStorage<T>(
    {
      parse: (storedValue, initialValue) => {
        const value =
          storedValue ?? getLegacyProviderSelection(providerId, storageKey);
        if (value === null) return initialValue;
        return parseValue ? (parseValue(value) ?? initialValue) : (value as T);
      },
      serialize: (value) => value,
    },
    { persistInitialValue: true },
  );
}

function createProviderSelectionAtomFamily<T extends string>(
  storageKey: string,
  parseValue?: (value: string) => T | null,
) {
  const emptyAtom = atom("" as T);
  const family = atomFamily((providerId: string) =>
    atomWithStorage<T>(
      getProviderSelectionStorageKey(storageKey, providerId),
      "" as T,
      createProviderSelectionStorage(providerId, storageKey, parseValue),
      { getOnInit: true },
    ),
  );
  return { emptyAtom, family };
}

const modelSelection = createProviderSelectionAtomFamily<string>(MODEL_STORAGE_KEY);
const newestAtPickSelection = createProviderSelectionAtomFamily<string>(
  NEWEST_AT_PICK_STORAGE_KEY,
);
const serviceTierSelection = createProviderSelectionAtomFamily<StoredServiceTier>(
  SERVICE_TIER_STORAGE_KEY,
  parseStoredServiceTier,
);
const reasoningLevelSelection =
  createProviderSelectionAtomFamily<StoredReasoningLevel>(
    REASONING_STORAGE_KEY,
    parseStoredReasoningLevel,
  );

const permissionModePreferenceStorage =
  createTabScopedStorage<StoredPermissionMode>(
    {
      parse: (storedValue, initialValue) =>
        storedValue === null
          ? initialValue
          : (parseStoredPermissionMode(storedValue) ?? initialValue),
      serialize: (value) => value,
    },
    { persistInitialValue: true },
  );

const permissionModeAtom = atomWithStorage<StoredPermissionMode>(
  PERMISSION_MODE_STORAGE_KEY,
  "",
  permissionModePreferenceStorage,
  { getOnInit: true },
);
const environmentSelectionAtom = atomWithStorage<string>(
  ENVIRONMENT_STORAGE_KEY,
  "",
  stringSelectionStorage,
  { getOnInit: true },
);
const projectEnvironmentSelectionAtomFamily = atomFamily((projectId: string) =>
  atomWithStorage<string>(
    getProjectScopedStorageKey(ENVIRONMENT_STORAGE_KEY, projectId),
    "",
    stringSelectionStorage,
    { getOnInit: true },
  ),
);
const machineSelectionAtomFamily = atomFamily((projectId: string) =>
  atomWithStorage<string>(
    getProjectScopedStorageKey(MACHINE_STORAGE_KEY, projectId),
    "",
    stringSelectionStorage,
    { getOnInit: true },
  ),
);

type SelectionAtom<T extends string> = WritableAtom<
  T,
  [SetStateAction<T>],
  void
>;

function usePersistedSelectionField<T extends string>(
  selectionAtom: SelectionAtom<T>,
): PersistedSelectionField<T> {
  const [value, setAtomValue] = useAtom(selectionAtom);
  const setValue = useCallback(
    (nextValue: T) => {
      setAtomValue(nextValue);
    },
    [setAtomValue],
  );
  return { setValue, value };
}

function useProviderSelectionField<T extends string>(
  selection: {
    emptyAtom: SelectionAtom<T>;
    family: (providerId: string) => SelectionAtom<T>;
  },
  providerId: string,
): PersistedSelectionField<T> {
  return usePersistedSelectionField(
    providerId ? selection.family(providerId) : selection.emptyAtom,
  );
}

export function usePromptBoxMachinePreference(
  projectId: string,
): PersistedSelectionField<string> {
  return usePersistedSelectionField(machineSelectionAtomFamily(projectId));
}

export function usePromptBoxProviderPreference(): PersistedSelectionField<string> {
  const [value, setAtomValue] = useAtom(providerIdAtom);
  const setValue = useCallback(
    (nextValue: string) => {
      if (nextValue !== value) {
        withLocalStorage((storage) => {
          storage.removeItem(MODEL_STORAGE_KEY);
          storage.removeItem(REASONING_STORAGE_KEY);
          storage.removeItem(SERVICE_TIER_STORAGE_KEY);
        }, undefined);
      }
      setAtomValue(nextValue);
    },
    [setAtomValue, value],
  );
  return { setValue, value };
}

export function usePromptBoxModelPreference(
  providerId: string,
): PersistedSelectionField<string> {
  return useProviderSelectionField(modelSelection, providerId);
}

/** The newest version of a model when the user last picked one by hand, or "?" until that harness's list is read. */
export function usePromptBoxNewestAtPick(
  providerId: string,
): PersistedSelectionField<string> {
  return useProviderSelectionField(newestAtPickSelection, providerId);
}

export function usePromptBoxServiceTierPreference(
  providerId: string,
): PersistedSelectionField<StoredServiceTier> {
  return useProviderSelectionField(serviceTierSelection, providerId);
}

export function usePromptBoxReasoningLevelPreference(
  providerId: string,
): PersistedSelectionField<StoredReasoningLevel> {
  return useProviderSelectionField(reasoningLevelSelection, providerId);
}

export function useSetPromptBoxProviderModelReasoningPreference(): (
  preference: PromptBoxProviderModelReasoningPreference,
) => void {
  const store = useStore();
  return useCallback(
    ({ providerId, model, reasoningLevel, serviceTier }) => {
      if (providerId.length === 0) return;
      store.set(modelSelection.family(providerId), model);
      store.set(newestAtPickSelection.family(providerId), "?");
      if (reasoningLevel !== undefined) {
        store.set(reasoningLevelSelection.family(providerId), reasoningLevel);
      }
      if (serviceTier !== undefined) {
        store.set(serviceTierSelection.family(providerId), serviceTier);
      }
    },
    [store],
  );
}

export function usePromptBoxPermissionModePreference(): PersistedSelectionField<StoredPermissionMode> {
  return usePersistedSelectionField(permissionModeAtom);
}

export function usePromptBoxEnvironmentPreference(
  projectId?: string | null,
): PersistedSelectionField<string> {
  const normalizedProjectId = projectId?.trim();
  const selectionAtom =
    normalizedProjectId && normalizedProjectId.length > 0
      ? projectEnvironmentSelectionAtomFamily(normalizedProjectId)
      : environmentSelectionAtom;
  return usePersistedSelectionField(selectionAtom);
}
