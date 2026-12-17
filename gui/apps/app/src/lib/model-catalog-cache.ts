import { availableModelSchema, isKnownModel, type AvailableModel } from "@cloudroom/domain";
import { noteStreamerModeModels } from "@cloudroom/shared-ui/lib/streamer-mode";
import { z } from "zod";
import { createLastKnownCache } from "@/lib/last-known-cache";

const cachedModelCatalogSchema = z.object({
  models: z.array(availableModelSchema),
  selectedOnlyModels: z.array(availableModelSchema),
});

const modelCatalogCache = createLastKnownCache({
  prefix: "room.model-catalog",
  version: "1",
  schema: cachedModelCatalogSchema,
  maxEntries: 8,
  obsoletePrefixes: ["room.claude-model-catalog"],
});

export function modelCatalogCacheKey({
  environmentId,
  hostId,
  providerId,
  projectId = null,
}: {
  environmentId: string | null;
  hostId: string | null;
  providerId: string | null;
  projectId?: string | null;
}): string {
  // A project's list stays apart from the machine's, whose key is unchanged (#1236).
  const project = projectId === null ? [] : [projectId];
  return modelCatalogCache.key(environmentId, hostId, providerId, ...project);
}

export const readCachedModelCatalog = modelCatalogCache.read;
export const writeCachedModelCatalog = modelCatalogCache.write;

/** Tells Streamer mode which names to cover: early-access models, and the user's own from config.json. */
export const noteModelNames = (models: readonly Pick<AvailableModel, "model" | "displayName" | "private">[]): void =>
  noteStreamerModeModels(models, (model) => model.private || !isKnownModel(model.model));
