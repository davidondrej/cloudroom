import { reasoningLevelValues } from "@cloudroom/domain";
import type { AvailableModel, ReasoningLevel } from "@cloudroom/domain";
import { agentModelFamilyId } from "./bridge/model-catalog.js";

interface CursorModelTuple {
  modelId: string;
  reasoningLevel?: ReasoningLevel;
}

const LEGACY_CURSOR_FAMILIES: ReadonlyMap<string, CursorModelTuple> = new Map([
  ["claude-4-sonnet", { modelId: "claude-sonnet-4" }],
  ["claude-4.5-opus", { modelId: "claude-opus-4-5" }],
  ["claude-4.5-sonnet", { modelId: "claude-sonnet-4-5" }],
  ["claude-4.6-opus", { modelId: "claude-opus-4-6" }],
  ["claude-4.6-sonnet", { modelId: "claude-sonnet-4-6" }],
  [
    "gemini-3.6-flash-minimal",
    { modelId: "gemini-3.6-flash", reasoningLevel: "low" },
  ],
  ["gpt-5.1-codex-max", { modelId: "gpt-5.1" }],
]);

const EFFORT_ORDER: ReadonlyMap<ReasoningLevel, number> = new Map(
  reasoningLevelValues.map((level, idx) => [level, idx]),
);

const CURSOR_PREFIX = "cursor-";

function stripCursorFamilyPrefix(rawId: string): string {
  const family = rawId === "auto" ? "default" : agentModelFamilyId(rawId);
  return family.startsWith(CURSOR_PREFIX)
    ? family.slice(CURSOR_PREFIX.length)
    : family;
}

function sortEfforts(
  efforts: Iterable<AvailableModel["supportedReasoningEfforts"][number]>,
): AvailableModel["supportedReasoningEfforts"] {
  return Array.from(efforts).sort(
    (left, right) =>
      (EFFORT_ORDER.get(left.reasoningEffort) ?? 0) -
      (EFFORT_ORDER.get(right.reasoningEffort) ?? 0),
  );
}

export function cursorParameterizedSelection(
  model: string,
  reasoningLevel: ReasoningLevel | undefined,
): CursorModelTuple {
  const bare = stripCursorFamilyPrefix(model);
  const mapped = LEGACY_CURSOR_FAMILIES.get(bare) ?? { modelId: bare };
  if (mapped.reasoningLevel !== undefined || reasoningLevel === undefined) {
    return mapped;
  }
  return { modelId: mapped.modelId, reasoningLevel };
}

interface IndexedCatalogEntry {
  model: AvailableModel;
  isDirect: boolean;
}

function normalizeCatalogEntry(entry: AvailableModel): IndexedCatalogEntry {
  const bare = stripCursorFamilyPrefix(entry.id);
  const target = cursorParameterizedSelection(
    entry.id,
    entry.defaultReasoningEffort,
  );
  const byLevel = new Map<
    ReasoningLevel,
    AvailableModel["supportedReasoningEfforts"][number]
  >();
  for (const effort of entry.supportedReasoningEfforts) {
    const resolvedLevel =
      cursorParameterizedSelection(entry.id, effort.reasoningEffort)
        .reasoningLevel ?? effort.reasoningEffort;
    if (!byLevel.has(resolvedLevel)) {
      byLevel.set(resolvedLevel, { ...effort, reasoningEffort: resolvedLevel });
    }
  }
  return {
    isDirect: bare === target.modelId,
    model: {
      ...entry,
      id: target.modelId,
      model: target.modelId,
      supportedReasoningEfforts: sortEfforts(byLevel.values()),
      defaultReasoningEffort:
        target.reasoningLevel ?? entry.defaultReasoningEffort,
    },
  };
}

export function buildCursorParameterizedModelCatalog(
  models: readonly AvailableModel[],
): AvailableModel[] {
  const merged = new Map<string, IndexedCatalogEntry>();
  for (const source of models) {
    const next = normalizeCatalogEntry(source);
    const existing = merged.get(next.model.id);
    if (!existing) {
      merged.set(next.model.id, next);
      continue;
    }
    const primary = next.isDirect && !existing.isDirect ? next : existing;
    const secondary = primary === next ? existing : next;
    const effortMap = new Map(
      primary.model.supportedReasoningEfforts.map((item) => [
        item.reasoningEffort,
        item,
      ]),
    );
    for (const item of secondary.model.supportedReasoningEfforts) {
      if (!effortMap.has(item.reasoningEffort)) {
        effortMap.set(item.reasoningEffort, item);
      }
    }
    merged.set(next.model.id, {
      isDirect: primary.isDirect,
      model: {
        ...primary.model,
        supportedReasoningEfforts: sortEfforts(effortMap.values()),
        isDefault: existing.model.isDefault || next.model.isDefault,
      },
    });
  }
  return Array.from(merged.values(), (entry) => entry.model);
}
