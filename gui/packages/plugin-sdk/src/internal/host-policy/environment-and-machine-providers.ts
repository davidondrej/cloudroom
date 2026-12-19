import { z } from "zod";
import {
  isNamespacedGlyph,
  isPluginOwnedIconPath,
} from "@cloudroom/domain/plugin-icon";
import { jsonValueSchema } from "@cloudroom/domain";
import type {
  PluginEnvironmentProviderDeclaration,
  PluginMachineProviderDeclaration,
  ServerAccessProviderDeclaration,
} from "../../backend-contract.js";
import type { JsonValue } from "../../json-value.js";
import type { StandardSchemaV1 } from "../../rpc-contract.js";
import {
  isNonNullObject,
  isRecordObject,
  isStandardSchema,
  PATH_SEPARATOR_PATTERN,
  PROVIDER_ID_PATTERN,
  standardSchemaToJsonSchema,
  validateProviderRelativePath,
} from "./primitives.js";

export const ENVIRONMENT_PROVIDER_ID_PATTERN = PROVIDER_ID_PATTERN;
export const ENVIRONMENT_PROVIDER_DISPLAY_NAME_MAX_CHARS = 80;
export const ENVIRONMENT_PROVIDER_DESCRIPTION_MAX_CHARS = 200;
export const MACHINE_PROVIDER_DESCRIPTION_MAX_CHARS = 200;

export const ENVIRONMENT_PROVIDER_REQUIREMENT_NAMES = [
  "projectCheckout",
  "gitCheckout",
  "gitRemote",
  "projectless",
] as const;

export type NormalizedPluginEnvironmentProviderRequirements = {
  [K in (typeof ENVIRONMENT_PROVIDER_REQUIREMENT_NAMES)[number]]: boolean;
};

export const environmentCompositionSchema = z
  .object({
    id: z.string().regex(ENVIRONMENT_PROVIDER_ID_PATTERN),
    displayName: z
      .string()
      .trim()
      .min(1)
      .max(ENVIRONMENT_PROVIDER_DISPLAY_NAME_MAX_CHARS),
    description: z
      .string()
      .trim()
      .min(1)
      .max(ENVIRONMENT_PROVIDER_DESCRIPTION_MAX_CHARS)
      .optional()
      .transform((value) => value ?? null),
    icon: z
      .string()
      .trim()
      .min(1)
      .transform((icon) =>
        isPluginOwnedIconPath(icon)
          ? validateProviderRelativePath(icon, "Composition icon")
          : icon,
      )
      .optional()
      .transform((value) => value ?? null),
    machineProviderId: z.string().regex(ENVIRONMENT_PROVIDER_ID_PATTERN),
    environmentProviderId: z.string().regex(ENVIRONMENT_PROVIDER_ID_PATTERN),
  })
  .strict();

export type NormalizedPluginEnvironmentComposition = z.infer<
  typeof environmentCompositionSchema
>;

export interface NormalizedPluginEnvironmentProvider {
  id: string;
  displayName: string;
  description: string | null;
  icon: string | null;
  requires: NormalizedPluginEnvironmentProviderRequirements;
  inputs: StandardSchemaV1 | null;
  inputsJsonSchema: JsonValue | null;
  availability: NonNullable<
    PluginEnvironmentProviderDeclaration["availability"]
  > | null;
  validate: NonNullable<
    PluginEnvironmentProviderDeclaration["validate"]
  > | null;
  experimental_existingPath: NonNullable<
    PluginEnvironmentProviderDeclaration["experimental_existingPath"]
  > | null;
  create: PluginEnvironmentProviderDeclaration["create"];
  restore: NonNullable<PluginEnvironmentProviderDeclaration["restore"]> | null;
  remove: PluginEnvironmentProviderDeclaration["remove"];
  policy: import("../../environment-provider.js").PluginEnvironmentProviderPolicy;
}

export interface NormalizedPluginMachineProvider {
  id: string;
  displayName: string;
  description: string;
  icon: string;
  ephemeral: boolean;
  inputs: StandardSchemaV1 | null;
  inputsJsonSchema: JsonValue | null;
  availability: NonNullable<
    PluginMachineProviderDeclaration["availability"]
  > | null;
  validate: NonNullable<PluginMachineProviderDeclaration["validate"]> | null;
  reconcileCleanup: PluginMachineProviderDeclaration["reconcileCleanup"];
  create: PluginMachineProviderDeclaration["create"];
  suspend: NonNullable<PluginMachineProviderDeclaration["suspend"]> | null;
  resume: NonNullable<PluginMachineProviderDeclaration["resume"]> | null;
  remove: PluginMachineProviderDeclaration["remove"];
}

type ProviderKindLabel = "environment provider" | "machine provider";

const SERVER_ACCESS_ID_PATTERN = /^[a-z][a-z0-9-]*$/u;

const environmentPolicySchema = z
  .object({
    retireGraceMs: z.number().int().nonnegative().nullable().default(300_000),
    pathKeys: z.enum(["per-thread", "per-attempt"]).default("per-thread"),
  })
  .strict();

function readProviderIdentity(
  label: ProviderKindLabel,
  declaration: { id: string; displayName: string },
): { id: string; displayName: string } {
  if (!isNonNullObject(declaration)) {
    throw new Error(`${label} declaration must be an object`);
  }
  const id = declaration.id;
  if (typeof id !== "string" || !ENVIRONMENT_PROVIDER_ID_PATTERN.test(id)) {
    throw new Error(
      `invalid ${label} id ${JSON.stringify(id)} — use 2-64 lowercase letters, digits, or "-", starting with a letter or digit`,
    );
  }
  const displayName =
    typeof declaration.displayName === "string"
      ? declaration.displayName.trim()
      : "";
  if (
    displayName.length === 0 ||
    displayName.length > ENVIRONMENT_PROVIDER_DISPLAY_NAME_MAX_CHARS
  ) {
    throw new Error(
      `${label} "${id}" needs a displayName of 1-${ENVIRONMENT_PROVIDER_DISPLAY_NAME_MAX_CHARS} characters`,
    );
  }
  return { id, displayName };
}

function checkProviderIconFormat(
  label: ProviderKindLabel,
  id: string,
  icon: string,
): void {
  if (isPluginOwnedIconPath(icon)) {
    validateProviderRelativePath(icon, `"${id}" icon`);
    return;
  }
  if (!isNamespacedGlyph(icon) && PATH_SEPARATOR_PATTERN.test(icon)) {
    throw new Error(
      `${label} "${id}" icon must be a glyph, declared icon, or plugin-relative path`,
    );
  }
}

function checkOptionalHook(
  label: ProviderKindLabel,
  id: string,
  candidate: unknown,
  phrase: string,
): void {
  if (candidate !== undefined && typeof candidate !== "function") {
    throw new Error(
      `${label} "${id}" declares ${phrase} that is not a function`,
    );
  }
}

function convertInputsSchema(
  label: ProviderKindLabel,
  id: string,
  inputs: StandardSchemaV1 | undefined,
): { schema: StandardSchemaV1; jsonSchema: JsonValue } | null {
  if (inputs === undefined) return null;
  if (!isStandardSchema(inputs)) {
    throw new Error(
      `${label} "${id}" declares an inputs that is not a Standard Schema v1 validator`,
    );
  }
  let serialized: unknown;
  try {
    serialized = JSON.parse(JSON.stringify(standardSchemaToJsonSchema(inputs)));
  } catch (err) {
    throw new Error(
      `${label} "${id}" declares an inputs validator that cannot be published as JSON Schema (${
        err instanceof Error ? err.message : String(err)
      }) — declare it with zod 4 or a validator exposing toJSONSchema()`,
    );
  }
  const parsed = jsonValueSchema.safeParse(serialized);
  if (!parsed.success) {
    throw new Error(
      `${label} "${id}" declares an inputs schema whose JSON Schema is not JSON-serializable`,
    );
  }
  return { schema: inputs, jsonSchema: parsed.data };
}

function normalizeRequirements(
  id: string,
  rawRequires: unknown,
): NormalizedPluginEnvironmentProviderRequirements {
  const obj = rawRequires ?? {};
  if (!isRecordObject(obj)) {
    throw new Error(
      `environment provider "${id}" declares a requires that is not an object`,
    );
  }
  const out = {} as NormalizedPluginEnvironmentProviderRequirements;
  for (const key of ENVIRONMENT_PROVIDER_REQUIREMENT_NAMES) {
    const val = obj[key];
    if (val !== undefined && typeof val !== "boolean") {
      throw new Error(
        `environment provider "${id}" declares a requires.${key} that is not a boolean`,
      );
    }
    out[key] = val === true;
  }
  if (out.gitCheckout) {
    out.projectCheckout = true;
  }
  if (out.projectless && (out.projectCheckout || out.gitRemote)) {
    throw new Error(
      `environment provider "${id}" declares requires.projectless together with a project requirement — a projectless thread has no checkout or remote`,
    );
  }
  return out;
}

export function validatePluginEnvironmentProviderDeclaration(
  declaration: PluginEnvironmentProviderDeclaration,
): NormalizedPluginEnvironmentProvider {
  const { id, displayName } = readProviderIdentity(
    "environment provider",
    declaration,
  );
  const description = z
    .string()
    .trim()
    .min(1)
    .max(ENVIRONMENT_PROVIDER_DESCRIPTION_MAX_CHARS)
    .optional()
    .transform((v) => v ?? null)
    .parse(declaration.description);
  const icon = z
    .string()
    .trim()
    .min(1)
    .optional()
    .transform((v) => v ?? null)
    .parse(declaration.icon);
  if (icon !== null) {
    checkProviderIconFormat("environment provider", id, icon);
  }

  const requires = normalizeRequirements(id, declaration.requires);
  const inputs = convertInputsSchema(
    "environment provider",
    id,
    declaration.inputs,
  );
  if (
    typeof declaration.create !== "function" ||
    typeof declaration.remove !== "function"
  ) {
    throw new Error(
      `environment provider "${id}" must declare create and remove functions`,
    );
  }
  checkOptionalHook(
    "environment provider",
    id,
    declaration.validate,
    "a validate",
  );
  checkOptionalHook(
    "environment provider",
    id,
    declaration.availability,
    "availability",
  );
  checkOptionalHook(
    "environment provider",
    id,
    declaration.experimental_existingPath,
    "experimental_existingPath",
  );
  checkOptionalHook(
    "environment provider",
    id,
    declaration.restore,
    "a restore",
  );

  return {
    id,
    displayName,
    description,
    icon,
    requires,
    inputs: inputs?.schema ?? null,
    inputsJsonSchema: inputs?.jsonSchema ?? null,
    availability: declaration.availability ?? null,
    validate: declaration.validate ?? null,
    experimental_existingPath: declaration.experimental_existingPath ?? null,
    create: declaration.create,
    restore: declaration.restore ?? null,
    remove: declaration.remove,
    policy: environmentPolicySchema.parse(declaration.policy ?? {}),
  };
}

export function validatePluginMachineProviderDeclaration(
  declaration: PluginMachineProviderDeclaration,
): NormalizedPluginMachineProvider {
  const { id, displayName } = readProviderIdentity(
    "machine provider",
    declaration,
  );
  const description = z
    .string()
    .trim()
    .min(1)
    .max(MACHINE_PROVIDER_DESCRIPTION_MAX_CHARS)
    .parse(declaration.description);
  const icon = z.string().trim().min(1).parse(declaration.icon);
  checkProviderIconFormat("machine provider", id, icon);

  const ephemeral = z.boolean().default(false).parse(declaration.ephemeral);
  const inputs = convertInputsSchema(
    "machine provider",
    id,
    declaration.inputs,
  );
  if (
    typeof declaration.create !== "function" ||
    typeof declaration.reconcileCleanup !== "function" ||
    typeof declaration.remove !== "function"
  ) {
    throw new Error(
      `machine provider "${id}" must declare create, reconcileCleanup and remove functions`,
    );
  }
  const hasSuspend = typeof declaration.suspend === "function";
  const hasResume = typeof declaration.resume === "function";
  if (hasSuspend !== hasResume) {
    throw new Error(
      `machine provider "${id}" must declare suspend and resume together`,
    );
  }
  checkOptionalHook("machine provider", id, declaration.validate, "a validate");
  checkOptionalHook(
    "machine provider",
    id,
    declaration.availability,
    "availability",
  );

  return {
    id,
    displayName,
    description,
    icon,
    ephemeral,
    inputs: inputs?.schema ?? null,
    inputsJsonSchema: inputs?.jsonSchema ?? null,
    availability: declaration.availability ?? null,
    validate: declaration.validate ?? null,
    reconcileCleanup: declaration.reconcileCleanup,
    create: declaration.create,
    suspend: declaration.suspend ?? null,
    resume: declaration.resume ?? null,
    remove: declaration.remove,
  };
}

export function validateServerAccessProviderDeclaration(
  declaration: ServerAccessProviderDeclaration,
): ServerAccessProviderDeclaration {
  if (!isNonNullObject(declaration)) {
    throw new Error("Invalid server access provider declaration");
  }
  if (
    typeof declaration.id !== "string" ||
    !SERVER_ACCESS_ID_PATTERN.test(declaration.id) ||
    declaration.id === "direct"
  ) {
    throw new Error("Invalid or reserved server access provider id");
  }
  if (
    typeof declaration.displayName !== "string" ||
    declaration.displayName.trim().length === 0 ||
    typeof declaration.description !== "string" ||
    declaration.description.trim().length === 0 ||
    typeof declaration.availability !== "function" ||
    typeof declaration.acquire !== "function" ||
    typeof declaration.release !== "function"
  ) {
    throw new Error("Invalid server access provider declaration");
  }
  return declaration;
}
