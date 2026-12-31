import {
  ACP_AGENT_MANAGED_REASONING_EFFORT,
  reasoningLevelValues,
  versionsOf,
  type AvailableModel,
  type ReasoningLevel,
  type ServiceTier,
} from "@cloudroom/domain";
import {
  isLocalProviderId,
  resolveLocalModelDisplayName,
} from "@cloudroom/process-utils/local-models";
import type { AcpConfigOption, AcpSessionModels } from "../wire.js";

interface ParsedModelLine {
  id: string;
  displayName: string;
  isDefault?: true;
}

export interface AcpNativeReasoningSupport {
  supportedReasoningEfforts: AvailableModel["supportedReasoningEfforts"];
  defaultReasoningEffort: ReasoningLevel;
}

export interface AgentModelCatalog {
  models: AvailableModel[];
  cliDefaultModelId?: string;
  resolveVariant(args: {
    model: string;
    reasoningLevel?: ReasoningLevel;
    serviceTier?: ServiceTier;
  }): string | undefined;
}

export const ACP_NATIVE_REASONING_EFFORTS: AvailableModel["supportedReasoningEfforts"] =
  [ACP_AGENT_MANAGED_REASONING_EFFORT];

const DASH_LINE_RE = /^(\S+) - (.+)$/;
const BULLET_LINE_RE = /^[*-]\s+(\S+)(?:\s+\(([^)]*)\))?$/u;
const SLASH_ID_RE = /^\S+\/\S+$/;

const EFFORT_SUFFIXES: readonly (readonly [string, ReasoningLevel])[] = [
  ["extra-high", "xhigh"],
  ["medium", "medium"],
  ["xhigh", "xhigh"],
  ["high", "high"],
  ["low", "low"],
  ["max", "max"],
  ["none", "none"],
];

const EFFORT_RANK: ReadonlyMap<ReasoningLevel, number> = new Map(
  reasoningLevelValues.map((lvl, idx) => [lvl, idx]),
);

const NATIVE_VALUE_TO_LEVEL: ReadonlyMap<string, ReasoningLevel> = new Map([
  ["none", "none"],
  ["off", "none"],
  ["minimal", "low"],
  ["low", "low"],
  ["medium", "medium"],
  ["high", "high"],
  ["xhigh", "xhigh"],
  ["ultracode", "ultracode"],
  ["max", "max"],
  ["ultra", "ultra"],
]);

const LEVEL_TO_NATIVE_VALUES: ReadonlyMap<ReasoningLevel, readonly string[]> =
  new Map([
    ["none", ["none", "off"]],
    ["low", ["low", "minimal"]],
    ["medium", ["medium"]],
    ["high", ["high"]],
    ["xhigh", ["xhigh"]],
    ["ultracode", ["ultracode", "xhigh"]],
    ["max", ["max", "xhigh"]],
    ["ultra", ["ultra", "max"]],
  ]);

const BRAND_CASING: ReadonlyMap<string, string> = new Map([
  ["gpt", "GPT"],
  ["glm", "GLM"],
  ["deepseek", "DeepSeek"],
  ["minimax", "MiniMax"],
  ["mimo", "MiMo"],
]);

const EFFORT_LABELS: ReadonlyMap<string, string> = new Map([
  ["extra-high", "Extra High"],
  ["medium", "Medium"],
  ["xhigh", "Extra High"],
  ["high", "High"],
  ["low", "Low"],
  ["max", "Max"],
  ["ultra", "Ultra"],
  ["none", "None"],
]);

function compareReasoningLevels(a: ReasoningLevel, b: ReasoningLevel): number {
  return (EFFORT_RANK.get(a) ?? 0) - (EFFORT_RANK.get(b) ?? 0);
}

function ensureOneDefault(models: AvailableModel[]): AvailableModel[] {
  if (models.length === 0 || models.some((m) => m.isDefault)) {
    return models;
  }
  return models.map((m, idx) => (idx === 0 ? { ...m, isDefault: true } : m));
}

export function parseAgentModelLines(stdout: string): ParsedModelLine[] {
  const parsed: ParsedModelLine[] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const dashMatch = DASH_LINE_RE.exec(line);
    if (dashMatch) {
      parsed.push({ id: dashMatch[1]!, displayName: dashMatch[2]! });
      continue;
    }
    const bulletMatch = BULLET_LINE_RE.exec(line);
    if (bulletMatch) {
      const id = bulletMatch[1]!;
      const note = bulletMatch[2];
      parsed.push(
        note === "default"
          ? { id, displayName: id, isDefault: true }
          : { id, displayName: id },
      );
      continue;
    }
    if (SLASH_ID_RE.test(line)) {
      parsed.push({ id: line, displayName: line });
    }
  }
  return parsed;
}

export function findAcpModelConfigOption(
  configOptions: readonly AcpConfigOption[] | undefined,
): AcpConfigOption | undefined {
  if (!configOptions || configOptions.length === 0) {
    return undefined;
  }
  return (
    configOptions.find((o) => o.category === "model" && o.id === "model") ??
    configOptions.find((o) => o.category === "model") ??
    configOptions.find((o) => o.id === "model")
  );
}

export function findAcpThoughtLevelConfigOption(
  configOptions: readonly AcpConfigOption[] | undefined,
): AcpConfigOption | undefined {
  return configOptions?.find((o) => o.category === "thought_level");
}

export function acpNativeReasoningLevelToValue(
  level: ReasoningLevel,
  thoughtLevelOption: AcpConfigOption,
): string | undefined {
  const candidates = LEVEL_TO_NATIVE_VALUES.get(level);
  if (!candidates) {
    return undefined;
  }
  const available = new Set(
    (thoughtLevelOption.options ?? []).map((opt) => opt.value),
  );
  return candidates.find((candidate) => available.has(candidate));
}

export function buildAcpNativeReasoningSupport(
  thoughtLevelOption: AcpConfigOption | undefined,
): AcpNativeReasoningSupport {
  if (!thoughtLevelOption) {
    return {
      supportedReasoningEfforts: ACP_NATIVE_REASONING_EFFORTS,
      defaultReasoningEffort: "medium",
    };
  }
  const byLevel = new Map<
    ReasoningLevel,
    { rawValue: string; description: string }
  >();
  for (const opt of thoughtLevelOption.options ?? []) {
    const level = NATIVE_VALUE_TO_LEVEL.get(opt.value);
    if (level === undefined) {
      continue;
    }
    const existing = byLevel.get(level);
    const shouldReplace =
      existing === undefined ||
      (existing.rawValue !== level && opt.value === level);
    if (shouldReplace) {
      byLevel.set(level, {
        rawValue: opt.value,
        description: opt.name ?? opt.value,
      });
    }
  }
  if (byLevel.size === 0) {
    return {
      supportedReasoningEfforts: [],
      defaultReasoningEffort: "medium",
    };
  }
  const sortedLevels = Array.from(byLevel.keys()).sort(compareReasoningLevels);
  const supportedReasoningEfforts = sortedLevels.map((lvl) => ({
    reasoningEffort: lvl,
    description: byLevel.get(lvl)!.description,
  }));
  const current = thoughtLevelOption.currentValue
    ? NATIVE_VALUE_TO_LEVEL.get(thoughtLevelOption.currentValue)
    : undefined;
  const defaultReasoningEffort =
    current !== undefined && byLevel.has(current) ? current : sortedLevels[0]!;
  return { supportedReasoningEfforts, defaultReasoningEffort };
}

function prettifySlashModelId(
  value: string,
  label: string | undefined,
): string {
  const effective = label ?? value;
  if (effective !== value || !value.includes("/")) {
    return effective;
  }
  const slug = value.slice(value.indexOf("/") + 1);
  const words = slug.split("-").map((token) => {
    const branded = BRAND_CASING.get(token);
    if (branded !== undefined) {
      return branded;
    }
    if (/^o\d/.test(token)) {
      return token;
    }
    return token.length > 0 ? token[0]!.toUpperCase() + token.slice(1) : token;
  });
  return words.join(" ").replace(/^GPT (?=\d)/, "GPT-");
}

export function buildModelCatalogFromConfigOptions(
  modelOption: AcpConfigOption | undefined,
  reasoningByModel?: ReadonlyMap<string, AcpNativeReasoningSupport>,
): AvailableModel[] {
  const opts = modelOption?.options;
  if (!opts || opts.length === 0) {
    return [];
  }
  const activeId = modelOption.currentValue;
  const models = opts.map((opt, idx): AvailableModel => {
    const reasoning = reasoningByModel?.get(opt.value) ?? {
      supportedReasoningEfforts: ACP_NATIVE_REASONING_EFFORTS,
      defaultReasoningEffort: "medium" as ReasoningLevel,
    };
    return {
      id: opt.value,
      model: opt.value,
      displayName: prettifySlashModelId(opt.value, opt.name),
      description: "",
      supportedReasoningEfforts: reasoning.supportedReasoningEfforts,
      defaultReasoningEffort: reasoning.defaultReasoningEffort,
      isDefault: activeId !== undefined ? opt.value === activeId : idx === 0,
    };
  });
  return ensureOneDefault(models);
}

function trimLocalPrefix(modelId: string): string {
  const segments = modelId.split(":");
  if (
    segments.length >= 3 &&
    segments[0]!.toLowerCase() === "custom" &&
    segments[1] &&
    isLocalProviderId(segments[1])
  ) {
    return segments.slice(2).join(":");
  }
  if (segments.length >= 2 && isLocalProviderId(segments[0])) {
    return segments.slice(1).join(":");
  }
  return modelId;
}

type SessionModelItem = NonNullable<
  AcpSessionModels["availableModels"]
>[number];

function extractRouteProvider(model: SessionModelItem): string | undefined {
  const fromDesc = model.description?.match(/^Provider:\s*([^\s,;|]+)/u);
  if (fromDesc?.[1]) {
    return fromDesc[1];
  }
  const segments = model.modelId.split(":");
  if (segments[0] === "custom" && segments[1]) {
    return segments[1];
  }
  if (segments.length >= 2 && isLocalProviderId(segments[0])) {
    return segments[0];
  }
  return undefined;
}

function formatSessionModelLabel(
  model: SessionModelItem,
  isLocal: boolean,
): string {
  const rawName = model.name ?? model.modelId;
  const dotIdx = rawName.indexOf(" · ");
  const providerPrefix = dotIdx > 0 ? rawName.slice(0, dotIdx) : "";
  const matchesDescription =
    dotIdx > 0 &&
    (model.description?.startsWith(`Provider: ${providerPrefix}`) ?? false);
  const body = matchesDescription ? rawName.slice(dotIdx + 3) : rawName;

  if (isLocal) {
    const bareId = trimLocalPrefix(model.modelId);
    const cleanedName = matchesDescription ? body : trimLocalPrefix(body);
    return resolveLocalModelDisplayName(
      bareId,
      cleanedName !== bareId ? cleanedName : undefined,
    );
  }
  return matchesDescription ? `${body} (${providerPrefix})` : rawName;
}

function dedupeLocalModels(models: AvailableModel[]): AvailableModel[] {
  const localKey = (m: AvailableModel): string | null => {
    if (!m.localOnly) {
      return null;
    }
    const provider = (m.routeProviderId ?? "")
      .toLowerCase()
      .replace(/^custom:/u, "");
    return `${provider}/${trimLocalPrefix(m.id).toLowerCase()}`;
  };

  const buckets = new Map<string, AvailableModel[]>();
  for (const m of models) {
    const k = localKey(m);
    if (k === null) {
      continue;
    }
    const list = buckets.get(k);
    if (list) {
      list.push(m);
    } else {
      buckets.set(k, [m]);
    }
  }

  const chosenByKey = new Map<string, AvailableModel>();
  for (const [k, group] of buckets) {
    const winner =
      group.find((m) => m.id.toLowerCase().startsWith("custom:")) ?? group[0]!;
    const markDefault = group.some((m) => m.isDefault);
    chosenByKey.set(
      k,
      winner.isDefault === markDefault
        ? winner
        : { ...winner, isDefault: markDefault },
    );
  }

  const result: AvailableModel[] = [];
  const emitted = new Set<string>();
  for (const m of models) {
    const k = localKey(m);
    if (k === null) {
      result.push(m);
    } else if (!emitted.has(k)) {
      emitted.add(k);
      result.push(chosenByKey.get(k)!);
    }
  }
  return result;
}

export function buildModelCatalogFromSessionModels(
  sessionModels: AcpSessionModels | undefined,
): AvailableModel[] {
  const list = sessionModels?.availableModels;
  if (!list || list.length === 0) {
    return [];
  }
  const activeId = sessionModels.currentModelId;
  const converted = list.map((item, idx): AvailableModel => {
    const routeProviderId = extractRouteProvider(item);
    const localOnly =
      isLocalProviderId(routeProviderId) || isLocalProviderId(item.modelId);
    return {
      id: item.modelId,
      model: item.modelId,
      displayName: formatSessionModelLabel(item, localOnly),
      ...(routeProviderId ? { routeProviderId } : {}),
      description: item.description ?? "",
      supportedReasoningEfforts: ACP_NATIVE_REASONING_EFFORTS,
      defaultReasoningEffort: "medium",
      isDefault: activeId !== undefined ? item.modelId === activeId : idx === 0,
      ...(localOnly ? { localOnly: true } : {}),
    };
  });
  return ensureOneDefault(dedupeLocalModels(converted));
}

interface ParsedVariant {
  familyKey: string;
  effort: ReasoningLevel;
  effortToken: string | undefined;
  fast: boolean;
  thinking: boolean;
}

function parseVariantId(modelId: string): ParsedVariant {
  let stem = modelId;
  let fast = false;
  if (stem.endsWith("-fast")) {
    fast = true;
    stem = stem.slice(0, -"-fast".length);
  }
  let thinking = false;
  if (stem.endsWith("-thinking")) {
    thinking = true;
    stem = stem.slice(0, -"-thinking".length);
  } else if (stem.includes("-thinking-")) {
    thinking = true;
    stem = stem.replace("-thinking-", "-");
  }
  for (const [suffix, effort] of EFFORT_SUFFIXES) {
    const tail = `-${suffix}`;
    if (stem.endsWith(tail)) {
      return {
        familyKey: stem.slice(0, -tail.length),
        effort,
        effortToken: suffix,
        fast,
        thinking,
      };
    }
  }
  return {
    familyKey: stem,
    effort: "medium",
    effortToken: undefined,
    fast,
    thinking,
  };
}

export function agentModelFamilyId(id: string): string {
  return parseVariantId(id).familyKey;
}

function formatFamilyLabel(
  rawLabel: string,
  effortToken: string | undefined,
): string {
  let label = rawLabel;
  const effortWord = effortToken ? EFFORT_LABELS.get(effortToken) : undefined;
  if (effortWord) {
    label = label.replace(new RegExp(`(^|\\s)${effortWord}(?=\\s|$)`), "$1");
  }
  return label
    .replace(/\s*\((?:NO ZDR|default|current)\)/gi, "")
    .replace(/(^|\s)(?:1M|Thinking)(?=\s|$)/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

interface TierSlots {
  normal?: string;
  fast?: string;
}

interface CatalogMember extends ParsedModelLine, ParsedVariant {}

export function buildAgentModelCatalog(
  rawModels: readonly ParsedModelLine[],
): AgentModelCatalog | null {
  const familyBuckets = new Map<string, CatalogMember[]>();
  for (const raw of rawModels) {
    const parsed = parseVariantId(raw.id);
    const list = familyBuckets.get(parsed.familyKey);
    const member: CatalogMember = { ...raw, ...parsed };
    if (list) {
      list.push(member);
    } else {
      familyBuckets.set(parsed.familyKey, [member]);
    }
  }
  if (familyBuckets.size === 0) {
    return null;
  }

  const catalogModels: AvailableModel[] = [];
  const tierIndex = new Map<string, Map<ReasoningLevel, TierSlots>>();
  const defaultLevelIndex = new Map<string, ReasoningLevel>();
  let cliDefaultModelId: string | undefined;

  for (const members of familyBuckets.values()) {
    const anyThinking = members.some((m) => m.thinking);
    const assigned = members.map((member) => ({
      member,
      level: member.thinking
        ? member.effort
        : anyThinking
          ? ("none" as ReasoningLevel)
          : member.effort,
    }));

    const tiers = new Map<ReasoningLevel, TierSlots>();
    const chosenEffortBySlot = new Map<string, ReasoningLevel>();
    const descriptionByLevel = new Map<ReasoningLevel, string>();

    for (const { member, level } of assigned) {
      if (!descriptionByLevel.has(level)) {
        descriptionByLevel.set(level, member.displayName);
      }
      const kind: keyof TierSlots = member.fast ? "fast" : "normal";
      const slotKey = `${level}:${kind}`;
      const slot = tiers.get(level) ?? {};
      const shouldPromoteMediumForNone =
        level === "none" &&
        member.effort === "medium" &&
        chosenEffortBySlot.get(slotKey) !== "medium";
      if (slot[kind] === undefined || shouldPromoteMediumForNone) {
        slot[kind] = member.id;
        chosenEffortBySlot.set(slotKey, member.effort);
        tiers.set(level, slot);
      }
    }

    const regularPool = assigned.filter((x) => !x.member.fast);
    const candidates = regularPool.length > 0 ? regularPool : assigned;
    const representative =
      candidates.find((x) => x.level === "medium") ??
      candidates.find((x) => x.level !== "none") ??
      candidates[0]!;
    const repMember = representative.member;

    const orderedLevels = Array.from(tiers.keys()).sort(compareReasoningLevels);
    catalogModels.push({
      id: repMember.id,
      model: repMember.id,
      displayName: formatFamilyLabel(
        repMember.displayName,
        repMember.effortToken,
      ),
      description: "",
      supportedReasoningEfforts: orderedLevels.map((lvl) => ({
        reasoningEffort: lvl,
        description: descriptionByLevel.get(lvl) ?? "",
      })),
      defaultReasoningEffort: representative.level,
      isDefault: catalogModels.length === 0,
    });

    if (repMember.isDefault) {
      cliDefaultModelId = repMember.id;
    }
    tierIndex.set(repMember.id, tiers);
    defaultLevelIndex.set(repMember.id, representative.level);
  }

  return {
    models: catalogModels,
    ...(cliDefaultModelId !== undefined ? { cliDefaultModelId } : {}),
    resolveVariant({ model, reasoningLevel, serviceTier }) {
      const tiers = tierIndex.get(model);
      if (!tiers) {
        return undefined;
      }
      const targetLevel = reasoningLevel ?? defaultLevelIndex.get(model);
      const slot =
        targetLevel !== undefined ? tiers.get(targetLevel) : undefined;
      if (!slot) {
        return undefined;
      }
      if (serviceTier === "fast" && slot.fast !== undefined) {
        return slot.fast;
      }
      return slot.normal ?? slot.fast;
    },
  };
}

/** Primary models lead the picker, the rest sit under "More". `claude-opus-*` is the newest Opus on the list. */
export function splitPrimaryModels(
  catalogModels: readonly AvailableModel[],
  primaryModels: readonly string[],
): { models: AvailableModel[]; selectedOnlyModels: AvailableModel[] } {
  const picked = primaryModels.flatMap((id) =>
    id.includes("*")
      ? versionsOf(id, catalogModels).slice(0, 1)
      : catalogModels.filter((model) => model.id === id),
  );
  if (picked.length === 0) {
    return { models: [...catalogModels], selectedOnlyModels: [] };
  }
  const secondary = catalogModels
    .filter((m) => !picked.includes(m))
    .map((m) => (m.isDefault ? { ...m, isDefault: false } : m));
  return {
    models: ensureOneDefault(picked),
    selectedOnlyModels: secondary,
  };
}
