import {
  availableModelSchema,
  isKnownModel,
  providerInfoSchema,
  resolvedThreadExecutionOptionsSchema,
  type AvailableModel,
} from "@cloudroom/domain";
import { systemEnvironmentProviderSchema } from "@cloudroom/server-contract";
import { noteStreamerModeModels } from "@cloudroom/shared-ui/lib/streamer-mode";
import { z } from "zod";
import { withLocalStorage } from "@/lib/settings/storage";

interface LastKnownCache<T> {
  key: (...scope: ReadonlyArray<string | null>) => string;
  read: (key: string) => T | null;
  write: (key: string, value: T) => void;
  clear: () => void;
}

const belongsTo = (key: string, family: string) =>
  key === family || key.startsWith(`${family}.`);

/** Keeps the last server answers, so the screen can paint before the server replies. Never throws. */
export function createLastKnownCache<T>({
  prefix,
  version,
  schema,
  maxEntries = Infinity,
  obsoletePrefixes = [],
}: {
  prefix: string;
  version: string;
  schema: z.ZodType<T>;
  maxEntries?: number;
  obsoletePrefixes?: readonly string[];
}): LastKnownCache<T> {
  const root = `${prefix}.${version}`;
  const limit = Math.max(1, maxEntries);
  let cleaned = false;

  const removeKeys = (storage: Storage, keys: readonly string[]) =>
    keys.forEach((key) => storage.removeItem(key));

  function tidy(storage: Storage, accessed: string, writing = false): void {
    // Looking through every stored key is slow. After the first time, only a write can go over the limit.
    if (cleaned && (!writing || limit === Infinity)) return;
    const keys = Object.keys(storage);
    if (!cleaned) {
      cleaned = true;
      const isStale = (key: string) =>
        (key.startsWith(`${prefix}.`) && !belongsTo(key, root)) ||
        obsoletePrefixes.some((obsolete) => belongsTo(key, obsolete));
      removeKeys(storage, keys.filter(isStale));
    }
    const entries = new Set(keys.filter((key) => belongsTo(key, root)));
    if (writing) entries.add(accessed);
    const others = [...entries].filter((key) => key !== accessed);
    removeKeys(storage, others.slice(0, Math.max(0, entries.size - limit)));
  }

  return {
    key: (...scope) => [root, ...scope.map((part) => part ?? "-")].join("."),
    read: (key) =>
      withLocalStorage((storage) => {
        tidy(storage, key);
        const stored = storage.getItem(key);
        return stored === null
          ? null
          : (schema.safeParse(JSON.parse(stored)).data ?? null);
      }, null),
    write: (key, value) =>
      withLocalStorage((storage) => {
        tidy(storage, key, true);
        storage.setItem(key, JSON.stringify(value));
      }, undefined),
    clear: () =>
      withLocalStorage(
        (storage) =>
          removeKeys(
            storage,
            Object.keys(storage).filter((key) => belongsTo(key, root)),
          ),
        undefined,
      ),
  };
}

type Scope<Name extends string> = Record<Name, string | null>;

const providers = createLastKnownCache({
  prefix: "room.provider-list",
  version: "2",
  schema: z.array(providerInfoSchema),
  maxEntries: 16,
});
export const providerListCacheKey = (
  scope: Scope<"environmentId" | "hostId">,
) => providers.key(scope.environmentId, scope.hostId);
export const readCachedProviderList = providers.read;
export const writeCachedProviderList = providers.write;

const environmentProviders = createLastKnownCache({
  prefix: "room.environment-provider-list",
  version: "1",
  schema: z.array(systemEnvironmentProviderSchema),
  maxEntries: 64,
});
export const environmentProviderListCacheKey = (
  scope: Scope<"projectId" | "hostId">,
) => environmentProviders.key(scope.projectId, scope.hostId);
export const readCachedEnvironmentProviderList = environmentProviders.read;
export const writeCachedEnvironmentProviderList = environmentProviders.write;

const modelCatalog = createLastKnownCache({
  prefix: "room.model-catalog",
  version: "1",
  schema: z.object({
    models: z.array(availableModelSchema),
    selectedOnlyModels: z.array(availableModelSchema),
  }),
  maxEntries: 8,
  obsoletePrefixes: ["room.claude-model-catalog"],
});
export const modelCatalogCacheKey = ({
  environmentId,
  hostId,
  providerId,
  projectId,
}: Scope<"environmentId" | "hostId" | "providerId"> & {
  projectId?: string | null;
}) =>
  modelCatalog.key(
    environmentId,
    hostId,
    providerId,
    ...(projectId == null ? [] : [projectId]),
  );
export const readCachedModelCatalog = modelCatalog.read;
export const writeCachedModelCatalog = modelCatalog.write;

/** Tells streamer mode which model names to cover: early-access ones, and any we don't know. */
export const noteModelNames = (
  models: readonly Pick<AvailableModel, "model" | "displayName" | "private">[],
): void =>
  noteStreamerModeModels(
    models,
    (model) => model.private === true || !isKnownModel(model.model),
  );

const threadExecutionOptions = createLastKnownCache({
  prefix: "room.thread-execution-options",
  version: "1",
  schema: resolvedThreadExecutionOptionsSchema,
});
export const threadExecutionOptionsCacheKey = (threadId: string) =>
  threadExecutionOptions.key(threadId);
export const readCachedThreadExecutionOptions = threadExecutionOptions.read;
export const writeCachedThreadExecutionOptions = threadExecutionOptions.write;
