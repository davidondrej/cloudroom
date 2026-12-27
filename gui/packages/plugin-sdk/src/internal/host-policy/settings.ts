import { z } from "zod";
import type {
  PluginSettingDescriptor,
  PluginSettingDescriptors,
  PluginSettingValue,
} from "../../backend-contract.js";
import type { StandardSchemaV1 } from "../../rpc-contract.js";
import { isStandardSchema, SETTING_KEY_PATTERN } from "./primitives.js";

const commonSettingFields = {
  label: z.string().min(1),
  description: z.string().min(1).optional(),
};

const stringValidatorSchema =
  z.custom<StandardSchemaV1<string, string>>(isStandardSchema);
const booleanValidatorSchema =
  z.custom<StandardSchemaV1<boolean, boolean>>(isStandardSchema);
const numberValidatorSchema =
  z.custom<StandardSchemaV1<number, number>>(isStandardSchema);

const descriptorUnionSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("string"),
      ...commonSettingFields,
      secret: z.literal(true).optional(),
      experimental_multiline: z.boolean().optional(),
      experimental_schema: stringValidatorSchema.optional(),
      default: z.string().optional(),
    })
    .strict()
    .refine(
      (desc) => !(desc.secret === true && desc.experimental_multiline === true),
      {
        message: "a secret setting cannot be experimental_multiline",
        path: ["experimental_multiline"],
      },
    ),
  z
    .object({
      type: z.literal("boolean"),
      ...commonSettingFields,
      experimental_schema: booleanValidatorSchema.optional(),
      default: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("number"),
      ...commonSettingFields,
      experimental_schema: numberValidatorSchema.optional(),
      default: z.number().finite().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("select"),
      ...commonSettingFields,
      options: z.array(z.string().min(1)).min(1),
      experimental_optionLabels: z
        .record(z.string().min(1), z.string().min(1))
        .optional(),
      experimental_schema: stringValidatorSchema.optional(),
      default: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("project"),
      ...commonSettingFields,
      experimental_schema: stringValidatorSchema.optional(),
      default: z.string().optional(),
    })
    .strict(),
]);

function runSyncSettingSchema<T extends string | number | boolean>(
  key: string,
  schema: StandardSchemaV1<T, T> | undefined,
  value: T,
): string | null {
  if (schema === undefined) return null;
  try {
    const outcome = schema["~standard"].validate(value);
    if (outcome instanceof Promise) {
      return `schema for setting "${key}" must validate synchronously`;
    }
    if (outcome.issues !== undefined) {
      return (
        outcome.issues[0]?.message ??
        `schema for setting "${key}" rejected the value`
      );
    }
    if (outcome.value !== value) {
      return `schema for setting "${key}" must not transform its value`;
    }
    return null;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return `schema for setting "${key}" failed: ${detail}`;
  }
}

function validateSingleSettingEntry(
  key: string,
  descriptor: PluginSettingDescriptor,
  value: unknown,
): string | null {
  if (value === null) return null;

  if (descriptor.type === "boolean") {
    if (typeof value !== "boolean") {
      return `setting "${key}" expects a boolean`;
    }
    return runSyncSettingSchema(key, descriptor.experimental_schema, value);
  }

  if (descriptor.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return `setting "${key}" expects a finite number`;
    }
    return runSyncSettingSchema(key, descriptor.experimental_schema, value);
  }

  if (typeof value !== "string") {
    return `setting "${key}" expects a string`;
  }
  if (descriptor.type === "select" && !descriptor.options.includes(value)) {
    return `setting "${key}" must be one of: ${descriptor.options.join(", ")}`;
  }
  return runSyncSettingSchema(key, descriptor.experimental_schema, value);
}

export function validateSettingsUpdate(
  descriptors: PluginSettingDescriptors,
  values: Record<string, unknown>,
): string[] {
  const problems: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    const desc = descriptors[key];
    if (!desc) {
      problems.push(`unknown setting "${key}"`);
      continue;
    }
    const problem = validateSingleSettingEntry(key, desc, value);
    if (problem !== null) {
      problems.push(problem);
    }
  }
  return problems;
}

export function registerSettingDescriptors(
  target: PluginSettingDescriptors,
  added: Record<string, unknown>,
): PluginSettingDescriptors {
  const staged: PluginSettingDescriptors = {};

  for (const [key, raw] of Object.entries(added)) {
    if (!SETTING_KEY_PATTERN.test(key)) {
      throw new Error(
        `invalid setting key "${key}" — use letters, digits, "-" and "_"`,
      );
    }
    if (key in target) {
      throw new Error(`setting "${key}" is already defined`);
    }

    const parsed = descriptorUnionSchema.safeParse(raw);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldPath = firstIssue?.path.join(".") ?? "";
      throw new Error(
        `invalid descriptor for setting "${key}"${fieldPath ? ` (${fieldPath})` : ""}: ${firstIssue?.message ?? "unknown error"}`,
      );
    }

    const desc = parsed.data;
    if (desc.type === "select") {
      if (desc.default !== undefined && !desc.options.includes(desc.default)) {
        throw new Error(
          `default for setting "${key}" must be one of its options`,
        );
      }
      const badLabelKey = Object.keys(
        desc.experimental_optionLabels ?? {},
      ).find((opt) => !desc.options.includes(opt));
      if (badLabelKey !== undefined) {
        throw new Error(
          `label for setting "${key}" names "${badLabelKey}", which is not one of its options`,
        );
      }
    }

    if (desc.default !== undefined) {
      const defaultErrors = validateSettingsUpdate(
        { [key]: desc },
        { [key]: desc.default },
      );
      if (defaultErrors.length > 0) {
        throw new Error(
          `invalid default for setting "${key}": ${defaultErrors[0]}`,
        );
      }
    }

    staged[key] = desc;
  }

  Object.assign(target, staged);
  return staged;
}

export function coerceStoredPluginSettingValue(
  descriptor: PluginSettingDescriptor,
  value: unknown,
): PluginSettingValue | undefined {
  let candidate = value;

  if (descriptor.type === "number") {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      const parsed = Number(trimmed);
      candidate =
        trimmed.length > 0 && Number.isFinite(parsed) ? parsed : undefined;
    } else if (typeof candidate === "number" && !Number.isFinite(candidate)) {
      candidate = undefined;
    }
  }

  const requiredType =
    descriptor.type === "boolean"
      ? "boolean"
      : descriptor.type === "number"
        ? "number"
        : "string";
  if (typeof candidate !== requiredType) {
    candidate = undefined;
  }

  if (
    descriptor.type === "select" &&
    typeof candidate === "string" &&
    !descriptor.options.includes(candidate)
  ) {
    candidate = undefined;
  }

  return (candidate as PluginSettingValue | undefined) ?? descriptor.default;
}
