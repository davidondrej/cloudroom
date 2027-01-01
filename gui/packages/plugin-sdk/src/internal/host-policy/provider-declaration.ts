import { z } from "zod";
import {
  isNamespacedGlyph,
  isPluginOwnedIconPath,
} from "@cloudroom/domain/plugin-icon";
import { PROVIDER_FORK_VALUES } from "@cloudroom/domain/provider-fork";
import {
  reasoningLevelValues,
  type ProviderNativeRoots,
} from "@cloudroom/domain";
import type {
  ExperimentalPluginProviderEnvEntry,
  PluginProviderCapabilities,
  PluginProviderCompletedTurnDisplay,
  PluginProviderComposerAction,
  PluginProviderDeclaration,
  PluginProviderFallbackModel,
  PluginProviderModelCatalogScope,
  PluginProviderPermissionMode,
} from "../../backend-contract.js";
import type { JsonValue } from "../../json-value.js";
import {
  isNonNullObject,
  normalizeProviderBridgeOptions,
  PATH_SEPARATOR_PATTERN,
  PLUGIN_PROVIDER_ENV_NAME_PATTERN,
  PROVIDER_ID_PATTERN,
  validateProviderRelativePath,
} from "./primitives.js";
import { validateProviderFallbackModels } from "./provider-fallback-models.js";
import {
  validateProviderCompletedTurnDisplay,
  validateProviderEnvPassthrough,
  validateProviderExtensionKinds,
  validateProviderLiteralArray,
  validateProviderModelCatalogScope,
  validateProviderNativeRoots,
  validateProviderOptionDescriptors,
  validateProviderStrings,
} from "./provider-fields.js";

export const PLUGIN_PROVIDER_ENV_MAX_ENTRIES = 32;
export const PLUGIN_PROVIDER_DISPLAY_NAME_MAX_CHARS = 80;

export const PLUGIN_PROVIDER_PERMISSION_MODE_VALUES = [
  "accept-edits",
  "auto",
  "full",
] as const satisfies readonly PluginProviderPermissionMode[];

export const PLUGIN_PROVIDER_REASONING_LEVEL_VALUES = reasoningLevelValues;

export const PLUGIN_PROVIDER_COMPOSER_ACTION_VALUES = [
  "plan",
  "goal",
] as const satisfies readonly PluginProviderComposerAction[];

const providerEnvEntrySchema = z
  .object({
    name: z.string().regex(PLUGIN_PROVIDER_ENV_NAME_PATTERN),
    value: z.union([
      z.string(),
      z.object({ serverPath: z.string().startsWith("/") }).strict(),
    ]),
    reason: z.string(),
  })
  .strict();

const providerEnvEntryListSchema = z
  .array(providerEnvEntrySchema)
  .max(PLUGIN_PROVIDER_ENV_MAX_ENTRIES)
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    for (let idx = 0; idx < entries.length; idx += 1) {
      const name = entries[idx]?.name;
      if (name === undefined) continue;
      if (seen.has(name)) {
        ctx.addIssue({
          code: "custom",
          path: [idx, "name"],
          message: "must be unique within one resolver",
        });
      }
      seen.add(name);
    }
  });

export function validatePluginProviderEnvEntries(
  value: unknown,
): ExperimentalPluginProviderEnvEntry[] {
  const parsed = providerEnvEntryListSchema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first?.path.length ? `[${first.path.join(".")}] ` : "";
    throw new Error(
      `provider environment contribution ${where}${first?.message ?? "is invalid"}`,
    );
  }
  return parsed.data;
}

export function validateProviderEnvContribution(
  label:
    | "provider environment contribution"
    | "provider environment health contribution",
  providerId: string,
  resolve: unknown,
  registered: ReadonlyMap<string, unknown>,
): void {
  if (typeof providerId !== "string" || providerId.trim().length === 0) {
    throw new Error(`${label} requires a provider id`);
  }
  if (registered.has(providerId)) {
    throw new Error(`${label} for "${providerId}" is already registered`);
  }
  if (typeof resolve !== "function") {
    throw new Error(`${label} requires a resolver function`);
  }
}

export function providerAlreadyRegisteredMessage(id: string): string {
  return `Provider "${id}" is already registered; a plugin cannot shadow an existing provider.`;
}

export type NormalizedPluginProviderDeclaration = Omit<
  PluginProviderDeclaration,
  | "experimental_nativeSkillRoots"
  | "experimental_nativeCommandRoots"
  | "experimental_resolvesNativeRoots"
> & {
  readonly experimental_nativeSkillRoots?: ProviderNativeRoots;
  readonly experimental_nativeCommandRoots?: ProviderNativeRoots;
  readonly experimental_resolvesNativeRoots: boolean;
  readonly completedTurnDisplay: PluginProviderCompletedTurnDisplay;
  readonly maintenance: {
    readonly health: boolean;
    readonly usage: boolean;
    readonly installation: boolean;
  };
  readonly models: {
    readonly fallback?: readonly PluginProviderFallbackModel[];
    readonly scope: PluginProviderModelCatalogScope;
    readonly experimental_asksFolderTrust?: boolean;
  };
};

const RENAMED_FIELDS_VERSION = "0.4.16";

const RENAMED_DECLARATION_FIELDS: Readonly<Record<string, string>> =
  Object.freeze({
    experimental_family: "family",
    experimental_strings: "strings",
    experimental_serviceTiers: "serviceTiers",
    experimental_reasoningLevels: "reasoningLevels",
    experimental_extensionKinds: "extensionKinds",
    experimental_models: "models",
    experimental_env: "env",
    experimental_deriveProviderOptions: "deriveProviderOptions",
  });

const MOVED_CAPABILITY_FIELDS: Readonly<Record<string, string>> = Object.freeze(
  {
    experimental_providerHealth: "maintenance.health",
    experimental_providerUsage: "maintenance.usage",
    experimental_providerInstallation: "maintenance.installation",
  },
);

const ALLOWED_EXPERIMENTAL_DECLARATION_FIELDS: ReadonlySet<string> = new Set([
  "experimental_bridgeOptions",
  "experimental_visibility",
  "experimental_modelDiscoveryRestart",
  "experimental_nativeSkillRoots",
  "experimental_nativeCommandRoots",
  "experimental_resolvesNativeRoots",
]);

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

const REQUIRED_CAPABILITY_BOOLEANS = [
  "supportsServiceTier",
  "supportsNativeUserQuestion",
  "supportsManualCompaction",
  "supportsThreadArchive",
  "supportsThreadRename",
] as const;

function assertNoStaleExperimentalKeys(args: {
  providerId: string;
  target: object;
  prefix: string;
  supported: ReadonlySet<string>;
  replacements: Readonly<Record<string, string>>;
  verb: "renamed" | "moved";
}): void {
  for (const key of Object.keys(args.target)) {
    if (!key.startsWith("experimental_") || args.supported.has(key)) continue;
    const field = `${args.prefix}${key}`;
    const targetName = Object.hasOwn(args.replacements, key)
      ? args.replacements[key]
      : undefined;
    if (targetName === undefined) {
      throw new Error(
        `provider "${args.providerId}": unknown declaration field "${field}"`,
      );
    }
    throw new Error(
      `provider "${args.providerId}": "${field}" was ${args.verb} to "${targetName}" in SDK ${RENAMED_FIELDS_VERSION}`,
    );
  }
}

function validateProviderIcon(
  providerId: string,
  rawIcon: unknown,
): string | undefined {
  if (rawIcon === undefined) return undefined;
  if (typeof rawIcon !== "string" || rawIcon.trim() === "") {
    throw new Error(
      `provider "${providerId}" icon must be a non-blank string — a named host glyph ("Zap"), a plugin-relative path ("./icons/agent.svg"), or a declared icon ("<pluginId>/<name>")`,
    );
  }
  if (isPluginOwnedIconPath(rawIcon)) {
    return validateProviderRelativePath(rawIcon, `"${providerId}" icon`);
  }
  if (isNamespacedGlyph(rawIcon)) {
    return rawIcon;
  }
  if (PATH_SEPARATOR_PATTERN.test(rawIcon)) {
    throw new Error(
      `provider "${providerId}" icon looks like a path but does not start with "./" — use "./icons/agent.svg" for a plugin file, "<pluginId>/<name>" for a declared icon, or a bare host glyph name like "Zap"`,
    );
  }
  return rawIcon;
}

function validateMaintenanceBlock(
  providerId: string,
  rawMaintenance: unknown,
): NormalizedPluginProviderDeclaration["maintenance"] {
  const block = rawMaintenance ?? {};
  if (!isNonNullObject(block)) {
    throw new Error(`provider "${providerId}" maintenance must be an object`);
  }
  const typed = block as Record<string, unknown>;
  for (const key of ["health", "usage", "installation"] as const) {
    const val = typed[key];
    if (val !== undefined && typeof val !== "boolean") {
      throw new Error(
        `provider "${providerId}" maintenance.${key} must be a boolean`,
      );
    }
  }
  return Object.freeze({
    health: (typed.health as boolean | undefined) ?? false,
    usage: (typed.usage as boolean | undefined) ?? false,
    installation: (typed.installation as boolean | undefined) ?? false,
  });
}

function validateCapabilitiesBlock(
  providerId: string,
  rawCapabilities: object,
): PluginProviderCapabilities {
  const caps = rawCapabilities as PluginProviderCapabilities;
  for (const field of REQUIRED_CAPABILITY_BOOLEANS) {
    if (typeof caps[field] !== "boolean") {
      throw new Error(
        `provider "${providerId}" capabilities.${field} must be a boolean`,
      );
    }
  }
  if (
    caps.resumesInNewFolder !== undefined &&
    typeof caps.resumesInNewFolder !== "boolean"
  ) {
    throw new Error(
      `provider "${providerId}" capabilities.resumesInNewFolder must be a boolean`,
    );
  }
  if (!(PROVIDER_FORK_VALUES as readonly string[]).includes(caps.fork)) {
    throw new Error(
      `provider "${providerId}" capabilities.fork must be one of ${PROVIDER_FORK_VALUES.join(", ")}`,
    );
  }
  return Object.freeze({
    supportsServiceTier: caps.supportsServiceTier,
    supportsNativeUserQuestion: caps.supportsNativeUserQuestion,
    fork: caps.fork,
    supportsManualCompaction: caps.supportsManualCompaction,
    resumesInNewFolder: caps.resumesInNewFolder ?? false,
    supportsThreadArchive: caps.supportsThreadArchive,
    supportsThreadRename: caps.supportsThreadRename,
    permissionModes: validateProviderLiteralArray({
      providerId,
      field: "capabilities.permissionModes",
      value: caps.permissionModes,
      allowed: PLUGIN_PROVIDER_PERMISSION_MODE_VALUES,
      requireNonEmpty: true,
    }),
    reasoningLevels: validateProviderLiteralArray({
      providerId,
      field: "capabilities.reasoningLevels",
      value: caps.reasoningLevels,
      allowed: PLUGIN_PROVIDER_REASONING_LEVEL_VALUES,
      requireNonEmpty: true,
    }),
  });
}

function validateOptionalBooleanFlag(
  providerId: string,
  field: string,
  value: unknown,
): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") {
    throw new Error(`provider "${providerId}" ${field} must be a boolean`);
  }
  return value;
}

function validateProviderMetadataExtras(
  id: string,
  declaration: PluginProviderDeclaration,
) {
  const strings =
    declaration.strings === undefined
      ? undefined
      : validateProviderStrings(id, declaration.strings);
  const serviceTiers =
    declaration.serviceTiers === undefined
      ? undefined
      : validateProviderOptionDescriptors({
          providerId: id,
          field: "serviceTiers",
          value: declaration.serviceTiers,
        });
  const reasoningLevels =
    declaration.reasoningLevels === undefined
      ? undefined
      : validateProviderOptionDescriptors({
          providerId: id,
          field: "reasoningLevels",
          value: declaration.reasoningLevels,
        });
  const extensionKinds =
    declaration.extensionKinds === undefined
      ? undefined
      : validateProviderExtensionKinds(id, declaration.extensionKinds);
  const fallbackModels =
    declaration.models === undefined
      ? undefined
      : validateProviderFallbackModels(id, declaration.models);
  const modelCatalogScope = validateProviderModelCatalogScope(
    id,
    declaration.models?.scope,
  );
  const asksFolderTrust = validateOptionalBooleanFlag(
    id,
    "models.experimental_asksFolderTrust",
    declaration.models?.experimental_asksFolderTrust,
  );
  const envPassthrough =
    declaration.env === undefined
      ? undefined
      : validateProviderEnvPassthrough(id, declaration.env);
  const nativeSkillRoots =
    declaration.experimental_nativeSkillRoots === undefined
      ? undefined
      : validateProviderNativeRoots(
          id,
          "experimental_nativeSkillRoots",
          declaration.experimental_nativeSkillRoots,
        );
  const nativeCommandRoots =
    declaration.experimental_nativeCommandRoots === undefined
      ? undefined
      : validateProviderNativeRoots(
          id,
          "experimental_nativeCommandRoots",
          declaration.experimental_nativeCommandRoots,
        );
  const modelDiscoveryRestart = validateOptionalBooleanFlag(
    id,
    "experimental_modelDiscoveryRestart",
    declaration.experimental_modelDiscoveryRestart,
  );
  const resolvesNativeRoots = validateOptionalBooleanFlag(
    id,
    "experimental_resolvesNativeRoots",
    declaration.experimental_resolvesNativeRoots,
  );
  const deriveProviderOptions = declaration.deriveProviderOptions;
  if (
    deriveProviderOptions !== undefined &&
    typeof deriveProviderOptions !== "function"
  ) {
    throw new Error(
      `provider "${id}" deriveProviderOptions must be a function (context) => providerOptions`,
    );
  }
  return {
    strings,
    serviceTiers,
    reasoningLevels,
    extensionKinds,
    fallbackModels,
    modelCatalogScope,
    asksFolderTrust,
    envPassthrough,
    nativeSkillRoots,
    nativeCommandRoots,
    modelDiscoveryRestart,
    resolvesNativeRoots,
    deriveProviderOptions,
  };
}

function readProviderHeader(declaration: PluginProviderDeclaration): {
  id: string;
  family: string | undefined;
  displayName: string;
  icon: string | undefined;
} {
  if (!isNonNullObject(declaration)) {
    throw new Error("provider declaration must be an object");
  }
  const id = declaration.id;
  if (typeof id !== "string" || !PROVIDER_ID_PATTERN.test(id)) {
    throw new Error(
      `invalid provider id ${JSON.stringify(id)} — use 2-64 lowercase letters, digits, and "-", starting with a letter or digit`,
    );
  }
  assertNoStaleExperimentalKeys({
    providerId: id,
    target: declaration,
    prefix: "",
    supported: ALLOWED_EXPERIMENTAL_DECLARATION_FIELDS,
    replacements: RENAMED_DECLARATION_FIELDS,
    verb: "renamed",
  });
  const family = declaration.family;
  if (
    family !== undefined &&
    (typeof family !== "string" || !PROVIDER_ID_PATTERN.test(family))
  ) {
    throw new Error(
      `provider "${id}" family must use the provider id grammar (2-64 lowercase letters, digits, and "-")`,
    );
  }
  const displayName =
    typeof declaration.displayName === "string"
      ? declaration.displayName.trim()
      : "";
  if (
    displayName.length === 0 ||
    displayName.length > PLUGIN_PROVIDER_DISPLAY_NAME_MAX_CHARS
  ) {
    throw new Error(
      `provider "${id}" displayName must be 1-${PLUGIN_PROVIDER_DISPLAY_NAME_MAX_CHARS} non-blank characters`,
    );
  }
  const icon = validateProviderIcon(id, declaration.icon);
  return { id, family, displayName, icon };
}

function validateVisibility(
  id: string,
  rawVisibility: unknown,
  hasHealthMaintenance: boolean,
): "always" | "installed" {
  const visibility = rawVisibility ?? "always";
  if (visibility !== "always" && visibility !== "installed") {
    throw new Error(
      `provider "${id}" experimental_visibility must be "always" or "installed"`,
    );
  }
  if (visibility === "installed" && !hasHealthMaintenance) {
    throw new Error(
      `provider "${id}" experimental_visibility "installed" requires maintenance.health`,
    );
  }
  return visibility;
}

export function validatePluginProviderDeclaration(
  declaration: PluginProviderDeclaration,
): NormalizedPluginProviderDeclaration {
  const { id, family, displayName, icon } = readProviderHeader(declaration);

  const capabilities = declaration.capabilities;
  if (!isNonNullObject(capabilities)) {
    throw new Error(`provider "${id}" capabilities must be an object`);
  }
  assertNoStaleExperimentalKeys({
    providerId: id,
    target: capabilities,
    prefix: "capabilities.",
    supported: EMPTY_STRING_SET,
    replacements: MOVED_CAPABILITY_FIELDS,
    verb: "moved",
  });

  const maintenance = validateMaintenanceBlock(id, declaration.maintenance);
  const normalizedCapabilities = validateCapabilitiesBlock(id, capabilities);
  const composerActions = validateProviderLiteralArray({
    providerId: id,
    field: "composerActions",
    value: declaration.composerActions,
    allowed: PLUGIN_PROVIDER_COMPOSER_ACTION_VALUES,
    requireNonEmpty: false,
  });
  const completedTurnDisplay = validateProviderCompletedTurnDisplay(
    id,
    declaration.completedTurnDisplay,
  );
  const bridgeOptions =
    declaration.experimental_bridgeOptions === undefined
      ? undefined
      : normalizeProviderBridgeOptions(
          id,
          declaration.experimental_bridgeOptions,
        );
  const visibility = validateVisibility(
    id,
    declaration.experimental_visibility,
    maintenance.health,
  );
  const extras = validateProviderMetadataExtras(id, declaration);

  return Object.freeze({
    id,
    displayName,
    ...(family === undefined ? {} : { family }),
    ...(icon === undefined ? {} : { icon }),
    ...(bridgeOptions === undefined
      ? {}
      : { experimental_bridgeOptions: bridgeOptions }),
    experimental_visibility: visibility,
    ...(extras.modelDiscoveryRestart === undefined
      ? {}
      : { experimental_modelDiscoveryRestart: extras.modelDiscoveryRestart }),
    maintenance,
    capabilities: normalizedCapabilities,
    composerActions,
    completedTurnDisplay,
    ...(extras.strings === undefined ? {} : { strings: extras.strings }),
    ...(extras.serviceTiers === undefined
      ? {}
      : { serviceTiers: extras.serviceTiers }),
    ...(extras.reasoningLevels === undefined
      ? {}
      : { reasoningLevels: extras.reasoningLevels }),
    ...(extras.extensionKinds === undefined
      ? {}
      : { extensionKinds: extras.extensionKinds }),
    models: Object.freeze({
      ...(extras.fallbackModels === undefined
        ? {}
        : { fallback: extras.fallbackModels }),
      scope: extras.modelCatalogScope,
      ...(extras.asksFolderTrust === undefined
        ? {}
        : { experimental_asksFolderTrust: extras.asksFolderTrust }),
    }),
    ...(extras.envPassthrough === undefined
      ? {}
      : { env: Object.freeze({ passthrough: extras.envPassthrough }) }),
    ...(extras.nativeSkillRoots === undefined
      ? {}
      : { experimental_nativeSkillRoots: extras.nativeSkillRoots }),
    ...(extras.nativeCommandRoots === undefined
      ? {}
      : { experimental_nativeCommandRoots: extras.nativeCommandRoots }),
    experimental_resolvesNativeRoots: extras.resolvesNativeRoots ?? false,
    ...(extras.deriveProviderOptions === undefined
      ? {}
      : { deriveProviderOptions: extras.deriveProviderOptions }),
  });
}

export function deriveValidatedProviderOptions(args: {
  declaration: PluginProviderDeclaration;
  context: Parameters<
    NonNullable<PluginProviderDeclaration["deriveProviderOptions"]>
  >[0];
}): Readonly<Record<string, JsonValue>> {
  const hook = args.declaration.deriveProviderOptions;
  if (hook === undefined) return Object.freeze({});
  return normalizeProviderBridgeOptions(
    args.declaration.id,
    hook(args.context),
    "deriveProviderOptions result",
  );
}
