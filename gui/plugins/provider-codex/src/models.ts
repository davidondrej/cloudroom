import {
  isRecord,
  reasoningEffortsForLevels,
  reasoningLevelSchema,
  type AvailableModel,
  type ModelReasoningEffort,
  type ReasoningLevel,
  type ServiceTier,
} from "@cloudroom/plugin-sdk/provider-bridge";

const FALLBACK_LEVELS: readonly ReasoningLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
];
const FALLBACK_EFFORTS: readonly ModelReasoningEffort[] =
  reasoningEffortsForLevels(FALLBACK_LEVELS);

const SUPPORTED_CODEX_LEVELS: ReadonlySet<ReasoningLevel> = new Set([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
]);

// Codex names the fast tier "priority"; tiers Cloudroom does not expose are ignored.
const CODEX_TO_ROOM_TIER = new Map<string, ServiceTier>([
  ["priority", "fast"],
  ["ultrafast", "ultrafast"],
]);

export function mapCodexReasoningLevelToRoom(
  value: unknown,
): ReasoningLevel | null {
  if (typeof value !== "string") return null;
  const result = reasoningLevelSchema.safeParse(value);
  return result.success ? result.data : null;
}

export function mapRoomReasoningLevelToCodex(
  level: ReasoningLevel,
): string | null {
  return SUPPORTED_CODEX_LEVELS.has(level) ? level : null;
}

function defaultEffortsCopy(): ModelReasoningEffort[] {
  return FALLBACK_EFFORTS.map((item) => ({ ...item }));
}

function normalizeEffortEntries(raw: unknown): ModelReasoningEffort[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return defaultEffortsCopy();
  }

  const collected: ModelReasoningEffort[] = [];
  const seenLevels = new Set<ReasoningLevel>();

  for (const candidate of raw) {
    if (!isRecord(candidate)) continue;
    const mapped = mapCodexReasoningLevelToRoom(candidate.reasoningEffort);
    if (!mapped || seenLevels.has(mapped)) continue;
    seenLevels.add(mapped);

    const rawDesc = candidate.description;
    const description =
      typeof rawDesc === "string" && rawDesc.length > 0
        ? rawDesc
        : reasoningEffortsForLevels([mapped])[0].description;
    collected.push({ reasoningEffort: mapped, description });
  }

  return collected.length > 0 ? collected : defaultEffortsCopy();
}

function normalizeServiceTiers(raw: unknown): ServiceTier[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const mapped: ServiceTier[] = [];
  for (const tier of raw) {
    if (!isRecord(tier) || typeof tier.id !== "string") continue;
    const target = CODEX_TO_ROOM_TIER.get(tier.id);
    if (target) mapped.push(target);
  }
  return mapped;
}

function normalizeModelRecord(entry: unknown): AvailableModel | null {
  if (!isRecord(entry)) return null;
  if (typeof entry.id !== "string" || entry.id.length === 0) return null;
  if (typeof entry.model !== "string" || entry.model.length === 0) return null;

  const supportedReasoningEfforts = normalizeEffortEntries(
    entry.supportedReasoningEfforts,
  );
  const preferredDefault = mapCodexReasoningLevelToRoom(
    entry.defaultReasoningEffort,
  );
  const defaultReasoningEffort =
    preferredDefault &&
    supportedReasoningEfforts.some(
      (item) => item.reasoningEffort === preferredDefault,
    )
      ? preferredDefault
      : supportedReasoningEfforts[0].reasoningEffort;

  const displayName =
    typeof entry.displayName === "string" && entry.displayName.length > 0
      ? entry.displayName
      : entry.model;
  const description =
    typeof entry.description === "string" ? entry.description : "";
  const serviceTiers = normalizeServiceTiers(entry.serviceTiers);

  return {
    id: entry.id,
    model: entry.model,
    displayName,
    description,
    supportedReasoningEfforts,
    defaultReasoningEffort,
    isDefault: entry.isDefault === true,
    ...(serviceTiers !== undefined ? { serviceTiers } : {}),
  };
}

export function parseModelsResponse(result: unknown): AvailableModel[] {
  if (!isRecord(result) || !Array.isArray(result.data)) {
    throw new Error("Invalid response from codex model/list.");
  }

  const parsedModels: AvailableModel[] = [];
  for (const item of result.data) {
    const model = normalizeModelRecord(item);
    if (model !== null) parsedModels.push(model);
  }

  if (parsedModels.length === 0) {
    throw new Error("Codex model/list returned no supported models.");
  }

  return parsedModels;
}
