import type { PluginProviderFallbackModel } from "../../backend-contract.js";
import { isRecordObject } from "./primitives.js";
import { requireProviderText } from "./provider-fields.js";

const PROVIDER_FALLBACK_MODELS_MAX = 64;

type FallbackEffortEntry =
  PluginProviderFallbackModel["supportedReasoningEfforts"][number];

function validateFallbackEfforts(
  providerId: string,
  field: string,
  rawEfforts: unknown,
): { efforts: readonly FallbackEffortEntry[]; levels: Set<string> } {
  if (!Array.isArray(rawEfforts) || rawEfforts.length === 0) {
    throw new Error(
      `provider "${providerId}" ${field}.supportedReasoningEfforts must be a non-empty array`,
    );
  }
  const levels = new Set<string>();
  const efforts = rawEfforts.map((entry, idx): FallbackEffortEntry => {
    const entryPath = `${field}.supportedReasoningEfforts[${idx}]`;
    if (!isRecordObject(entry)) {
      throw new Error(
        `provider "${providerId}" ${entryPath} must be { reasoningEffort, description }`,
      );
    }
    const level = requireProviderText(
      providerId,
      `${entryPath}.reasoningEffort`,
      Reflect.get(entry, "reasoningEffort"),
    );
    const label = Reflect.get(entry, "label");
    if (levels.has(level)) {
      throw new Error(
        `provider "${providerId}" ${field}.supportedReasoningEfforts repeats ${JSON.stringify(level)}`,
      );
    }
    levels.add(level);
    return Object.freeze({
      reasoningEffort: level,
      ...(label === undefined
        ? {}
        : {
            label: requireProviderText(providerId, `${entryPath}.label`, label),
          }),
      description: requireProviderText(
        providerId,
        `${entryPath}.description`,
        Reflect.get(entry, "description"),
      ),
    });
  });
  return { efforts: Object.freeze(efforts), levels };
}

function validateFallbackCredits(
  providerId: string,
  field: string,
  rawCredits: unknown,
): NonNullable<
  NonNullable<PluginProviderFallbackModel["modelInfo"]>["creditsPer1M"]
> {
  if (!isRecordObject(rawCredits)) {
    throw new Error(
      `provider "${providerId}" ${field}.modelInfo.creditsPer1M must be an object`,
    );
  }
  const input = rawCredits.input;
  const output = rawCredits.output;
  if (
    typeof input !== "number" ||
    !Number.isFinite(input) ||
    input < 0 ||
    typeof output !== "number" ||
    !Number.isFinite(output) ||
    output < 0
  ) {
    throw new Error(
      `provider "${providerId}" ${field}.modelInfo.creditsPer1M requires non-negative input and output`,
    );
  }
  const cached = rawCredits.cachedInput;
  if (
    cached !== undefined &&
    (typeof cached !== "number" || !Number.isFinite(cached) || cached < 0)
  ) {
    throw new Error(
      `provider "${providerId}" ${field}.modelInfo.creditsPer1M.cachedInput must be non-negative`,
    );
  }
  return Object.freeze({
    input,
    output,
    ...(cached === undefined ? {} : { cachedInput: cached }),
  });
}

function validateFallbackModelInfo(
  providerId: string,
  field: string,
  rawInfo: unknown,
): PluginProviderFallbackModel["modelInfo"] {
  if (rawInfo === undefined) return undefined;
  if (!isRecordObject(rawInfo)) {
    throw new Error(
      `provider "${providerId}" ${field}.modelInfo must be an object`,
    );
  }
  const info: NonNullable<PluginProviderFallbackModel["modelInfo"]> = {};
  if (rawInfo.creator !== undefined) {
    info.creator = requireProviderText(
      providerId,
      `${field}.modelInfo.creator`,
      rawInfo.creator,
    );
  }
  if (rawInfo.parameters !== undefined) {
    info.parameters = requireProviderText(
      providerId,
      `${field}.modelInfo.parameters`,
      rawInfo.parameters,
    );
  }
  if (rawInfo.contextWindow !== undefined) {
    if (
      typeof rawInfo.contextWindow !== "number" ||
      !Number.isInteger(rawInfo.contextWindow) ||
      rawInfo.contextWindow <= 0
    ) {
      throw new Error(
        `provider "${providerId}" ${field}.modelInfo.contextWindow must be a positive integer`,
      );
    }
    info.contextWindow = rawInfo.contextWindow;
  }
  if (rawInfo.vision !== undefined) {
    if (typeof rawInfo.vision !== "boolean") {
      throw new Error(
        `provider "${providerId}" ${field}.modelInfo.vision must be a boolean`,
      );
    }
    info.vision = rawInfo.vision;
  }
  if (rawInfo.zeroDataRetention !== undefined) {
    if (typeof rawInfo.zeroDataRetention !== "boolean") {
      throw new Error(
        `provider "${providerId}" ${field}.modelInfo.zeroDataRetention must be a boolean`,
      );
    }
    info.zeroDataRetention = rawInfo.zeroDataRetention;
  }
  if (rawInfo.creditsPer1M !== undefined) {
    info.creditsPer1M = validateFallbackCredits(
      providerId,
      field,
      rawInfo.creditsPer1M,
    );
  }
  if (rawInfo.newUntil !== undefined) {
    info.newUntil = requireProviderText(
      providerId,
      `${field}.modelInfo.newUntil`,
      rawInfo.newUntil,
    );
  }
  if (rawInfo.selfhosted !== undefined) {
    if (typeof rawInfo.selfhosted !== "boolean") {
      throw new Error(
        `provider "${providerId}" ${field}.modelInfo.selfhosted must be a boolean`,
      );
    }
    info.selfhosted = rawInfo.selfhosted;
  }
  return Object.keys(info).length > 0 ? Object.freeze(info) : undefined;
}

function validateSingleFallbackModel(
  providerId: string,
  entry: unknown,
  index: number,
  seenIds: Set<string>,
): PluginProviderFallbackModel {
  const field = `models.fallback[${index}]`;
  if (!isRecordObject(entry)) {
    throw new Error(`provider "${providerId}" ${field} must be an object`);
  }
  const rec: Record<string, unknown> = Object.fromEntries(
    Object.entries(entry),
  );
  const id = requireProviderText(providerId, `${field}.id`, rec.id);
  if (seenIds.has(id)) {
    throw new Error(
      `provider "${providerId}" models.fallback id ${JSON.stringify(id)} is duplicated`,
    );
  }
  seenIds.add(id);

  const displayName = requireProviderText(
    providerId,
    `${field}.displayName`,
    rec.displayName,
  );
  const description = requireProviderText(
    providerId,
    `${field}.description`,
    rec.description,
  );
  const { efforts, levels } = validateFallbackEfforts(
    providerId,
    field,
    rec.supportedReasoningEfforts,
  );

  const defaultEffort = rec.defaultReasoningEffort;
  if (typeof defaultEffort !== "string" || !levels.has(defaultEffort)) {
    throw new Error(
      `provider "${providerId}" ${field}.defaultReasoningEffort must be one of its supportedReasoningEfforts`,
    );
  }
  if (typeof rec.isDefault !== "boolean") {
    throw new Error(
      `provider "${providerId}" ${field}.isDefault must be a boolean`,
    );
  }

  const parameterCount =
    rec.parameterCount === undefined
      ? undefined
      : requireProviderText(
          providerId,
          `${field}.parameterCount`,
          rec.parameterCount,
        );
  const modelInfo = validateFallbackModelInfo(providerId, field, rec.modelInfo);

  return Object.freeze({
    id,
    displayName,
    description,
    supportedReasoningEfforts: efforts,
    defaultReasoningEffort: defaultEffort,
    isDefault: rec.isDefault,
    ...(parameterCount === undefined ? {} : { parameterCount }),
    ...(modelInfo === undefined ? {} : { modelInfo }),
  });
}

export function validateProviderFallbackModels(
  providerId: string,
  value: unknown,
): readonly PluginProviderFallbackModel[] | undefined {
  if (!isRecordObject(value)) {
    throw new Error(`provider "${providerId}" models must be an object`);
  }
  const fallback = Reflect.get(value, "fallback");
  if (fallback === undefined) return undefined;
  if (!Array.isArray(fallback)) {
    throw new Error(
      `provider "${providerId}" models.fallback must be an array`,
    );
  }
  if (fallback.length > PROVIDER_FALLBACK_MODELS_MAX) {
    throw new Error(
      `provider "${providerId}" models.fallback lists more than ${PROVIDER_FALLBACK_MODELS_MAX} models`,
    );
  }

  const seenIds = new Set<string>();
  let defaultCount = 0;
  const models = fallback.map((entry, idx) => {
    const parsed = validateSingleFallbackModel(providerId, entry, idx, seenIds);
    if (parsed.isDefault) defaultCount += 1;
    return parsed;
  });

  if (models.length > 0 && defaultCount !== 1) {
    throw new Error(
      `provider "${providerId}" models.fallback must mark exactly one model isDefault (found ${defaultCount})`,
    );
  }
  return Object.freeze(models);
}
