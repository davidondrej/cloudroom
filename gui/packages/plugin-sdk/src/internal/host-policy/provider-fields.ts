import {
  COMPLETED_TURN_DISPLAY_VALUES,
  DEFAULT_COMPLETED_TURN_DISPLAY,
} from "@cloudroom/domain/completed-turn-display";
import {
  normalizeProviderNativeRoots,
  providerNativeRootsInputSchema,
  providerNativeRootsSchema,
  type ProviderNativeRoots,
} from "@cloudroom/domain";
import type {
  PluginProviderCompletedTurnDisplay,
  PluginProviderExtensionKindDeclaration,
  PluginProviderModelCatalogScope,
  PluginProviderOptionDescriptor,
  PluginProviderStrings,
} from "../../backend-contract.js";
import {
  CLI_COMMAND_NAME_PATTERN,
  isRecordObject,
  isStandardSchema,
  PLUGIN_PROVIDER_ENV_NAME_PATTERN,
} from "./primitives.js";

const PROVIDER_STRING_MAX_CHARS = 512;
const PROVIDER_EXTENSION_KINDS_MAX = 32;
const PROVIDER_ENV_PASSTHROUGH_MAX = 32;

const MODEL_CATALOG_SCOPES = [
  "host",
  "workspace",
] as const satisfies readonly PluginProviderModelCatalogScope[];

const COMPLETED_TURN_DISPLAYS =
  COMPLETED_TURN_DISPLAY_VALUES satisfies readonly PluginProviderCompletedTurnDisplay[];

export function requireProviderText(
  providerId: string,
  field: string,
  value: unknown,
): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > PROVIDER_STRING_MAX_CHARS
  ) {
    throw new Error(
      `provider "${providerId}" ${field} must be a non-blank string of at most ${PROVIDER_STRING_MAX_CHARS} characters`,
    );
  }
  return value;
}

export function validateProviderLiteralArray<T extends string>(args: {
  providerId: string;
  field: string;
  value: unknown;
  allowed: readonly T[];
  requireNonEmpty: boolean;
}): readonly T[] {
  const { providerId, field, value, allowed, requireNonEmpty } = args;
  if (!Array.isArray(value)) {
    throw new Error(`provider "${providerId}" ${field} must be an array`);
  }
  if (requireNonEmpty && value.length === 0) {
    throw new Error(
      `provider "${providerId}" ${field} must include at least one entry`,
    );
  }
  const seen = new Set<T>();
  const out: T[] = [];
  for (const item of value) {
    if (
      typeof item !== "string" ||
      !(allowed as readonly string[]).includes(item)
    ) {
      throw new Error(
        `provider "${providerId}" ${field} entry ${JSON.stringify(item)} is invalid; use one of ${allowed.join(", ")}`,
      );
    }
    const typed = item as T;
    if (seen.has(typed)) {
      throw new Error(
        `provider "${providerId}" ${field} entry ${JSON.stringify(item)} is duplicated`,
      );
    }
    seen.add(typed);
    out.push(typed);
  }
  return Object.freeze(out);
}

export function validateProviderStrings(
  providerId: string,
  value: unknown,
): PluginProviderStrings {
  if (!isRecordObject(value)) {
    throw new Error(`provider "${providerId}" strings must be an object`);
  }
  const record: Record<string, unknown> = Object.fromEntries(
    Object.entries(value),
  );
  const readReq = (k: "signInHint" | "expiredHint" | "installUrl") =>
    requireProviderText(providerId, `strings.${k}`, record[k]);
  const readOpt = (k: "signInCommand" | "brandPrefix" | "planModeCopy") =>
    record[k] === undefined
      ? undefined
      : requireProviderText(providerId, `strings.${k}`, record[k]);

  let iconTint: PluginProviderStrings["iconTint"];
  if (record.iconTint !== undefined) {
    if (!isRecordObject(record.iconTint)) {
      throw new Error(
        `provider "${providerId}" strings.iconTint must be { light, dark }`,
      );
    }
    const tintObj: Record<string, unknown> = Object.fromEntries(
      Object.entries(record.iconTint),
    );
    iconTint = Object.freeze({
      light: requireProviderText(
        providerId,
        "strings.iconTint.light",
        tintObj.light,
      ),
      dark: requireProviderText(
        providerId,
        "strings.iconTint.dark",
        tintObj.dark,
      ),
    });
  }

  const signInCommand = readOpt("signInCommand");
  const brandPrefix = readOpt("brandPrefix");
  const planModeCopy = readOpt("planModeCopy");

  return Object.freeze({
    signInHint: readReq("signInHint"),
    expiredHint: readReq("expiredHint"),
    installUrl: readReq("installUrl"),
    ...(signInCommand === undefined ? {} : { signInCommand }),
    ...(brandPrefix === undefined ? {} : { brandPrefix }),
    ...(planModeCopy === undefined ? {} : { planModeCopy }),
    ...(iconTint === undefined ? {} : { iconTint }),
  });
}

export function validateProviderOptionDescriptors(args: {
  providerId: string;
  field: string;
  value: unknown;
}): readonly PluginProviderOptionDescriptor[] {
  const { providerId, field, value } = args;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(
      `provider "${providerId}" ${field} must be a non-empty array of { id, label, description? }`,
    );
  }
  const seenIds = new Set<string>();
  const items = value.map((entry, idx): PluginProviderOptionDescriptor => {
    if (!isRecordObject(entry)) {
      throw new Error(
        `provider "${providerId}" ${field}[${idx}] must be { id, label, description? }`,
      );
    }
    const rec: Record<string, unknown> = Object.fromEntries(
      Object.entries(entry),
    );
    const id = requireProviderText(providerId, `${field}[${idx}].id`, rec.id);
    if (seenIds.has(id)) {
      throw new Error(
        `provider "${providerId}" ${field} id ${JSON.stringify(id)} is duplicated`,
      );
    }
    seenIds.add(id);
    const label = requireProviderText(
      providerId,
      `${field}[${idx}].label`,
      rec.label,
    );
    const description =
      rec.description === undefined
        ? undefined
        : requireProviderText(
            providerId,
            `${field}[${idx}].description`,
            rec.description,
          );
    return Object.freeze({
      id,
      label,
      ...(description === undefined ? {} : { description }),
    });
  });
  return Object.freeze(items);
}

export function validateProviderExtensionKinds(
  providerId: string,
  value: unknown,
): Readonly<Record<string, PluginProviderExtensionKindDeclaration>> {
  if (!isRecordObject(value)) {
    throw new Error(
      `provider "${providerId}" extensionKinds must be an object keyed by kind name`,
    );
  }
  const pairs = Object.entries(value);
  if (pairs.length > PROVIDER_EXTENSION_KINDS_MAX) {
    throw new Error(
      `provider "${providerId}" extensionKinds declares more than ${PROVIDER_EXTENSION_KINDS_MAX} kinds`,
    );
  }
  const out: Record<string, PluginProviderExtensionKindDeclaration> = {};
  for (const [name, decl] of pairs) {
    if (!CLI_COMMAND_NAME_PATTERN.test(name)) {
      throw new Error(
        `provider "${providerId}" extensionKinds name ${JSON.stringify(name)} must match ${CLI_COMMAND_NAME_PATTERN}u`,
      );
    }
    if (!isRecordObject(decl)) {
      throw new Error(
        `provider "${providerId}" extensionKinds.${name} must be { item?, state? }`,
      );
    }
    const item = Reflect.get(decl, "item");
    const state = Reflect.get(decl, "state");
    if (item === undefined && state === undefined) {
      throw new Error(
        `provider "${providerId}" extensionKinds.${name} must declare an item schema, a state schema, or both`,
      );
    }
    if (item !== undefined && !isStandardSchema(item)) {
      throw new Error(
        `provider "${providerId}" extensionKinds.${name}.item must be a Standard Schema v1 validator`,
      );
    }
    if (state !== undefined && !isStandardSchema(state)) {
      throw new Error(
        `provider "${providerId}" extensionKinds.${name}.state must be a Standard Schema v1 validator`,
      );
    }
    out[name] = Object.freeze({
      ...(item === undefined ? {} : { item }),
      ...(state === undefined ? {} : { state }),
    });
  }
  return Object.freeze(out);
}

export function validateProviderEnvPassthrough(
  providerId: string,
  value: unknown,
): readonly string[] {
  if (!isRecordObject(value)) {
    throw new Error(
      `provider "${providerId}" env must be { passthrough: [...] }`,
    );
  }
  const passthrough = Reflect.get(value, "passthrough");
  if (!Array.isArray(passthrough)) {
    throw new Error(
      `provider "${providerId}" env.passthrough must be an array of variable names`,
    );
  }
  if (passthrough.length > PROVIDER_ENV_PASSTHROUGH_MAX) {
    throw new Error(
      `provider "${providerId}" env.passthrough names more than ${PROVIDER_ENV_PASSTHROUGH_MAX} variables`,
    );
  }
  const seen = new Set<string>();
  for (const name of passthrough) {
    if (
      typeof name !== "string" ||
      !PLUGIN_PROVIDER_ENV_NAME_PATTERN.test(name)
    ) {
      throw new Error(
        `provider "${providerId}" env.passthrough entries must match ${PLUGIN_PROVIDER_ENV_NAME_PATTERN}u`,
      );
    }
    if (seen.has(name)) {
      throw new Error(
        `provider "${providerId}" env.passthrough repeats ${JSON.stringify(name)}`,
      );
    }
    seen.add(name);
  }
  return Object.freeze([...seen]);
}

export function validateProviderNativeRoots(
  providerId: string,
  field: "experimental_nativeSkillRoots" | "experimental_nativeCommandRoots",
  value: unknown,
): ProviderNativeRoots {
  const inputCheck = providerNativeRootsInputSchema.safeParse(value);
  if (!inputCheck.success) {
    const issue = inputCheck.error.issues[0];
    const where = issue?.path.length ? `.${issue.path.join(".")}` : "";
    throw new Error(
      `provider "${providerId}" ${field}${where} ${issue?.message ?? "is invalid"}`,
    );
  }
  const wireCheck = providerNativeRootsSchema.safeParse(
    normalizeProviderNativeRoots(inputCheck.data),
  );
  if (!wireCheck.success) {
    const issue = wireCheck.error.issues[0];
    const where = issue?.path.length ? `.${issue.path.join(".")}` : "";
    throw new Error(
      `provider "${providerId}" ${field}${where} ${issue?.message ?? "is invalid"}`,
    );
  }
  return Object.freeze({
    user: Object.freeze(wireCheck.data.user.map((r) => Object.freeze(r))),
    project: Object.freeze(wireCheck.data.project.map((r) => Object.freeze(r))),
  }) as ProviderNativeRoots;
}

export function validateProviderModelCatalogScope(
  providerId: string,
  value: unknown,
): PluginProviderModelCatalogScope {
  if (value === undefined) return "workspace";
  if (
    typeof value !== "string" ||
    !(MODEL_CATALOG_SCOPES as readonly string[]).includes(value)
  ) {
    throw new Error(
      `provider "${providerId}" models.scope must be one of ${MODEL_CATALOG_SCOPES.join(", ")}`,
    );
  }
  return value as PluginProviderModelCatalogScope;
}

export function validateProviderCompletedTurnDisplay(
  providerId: string,
  value: unknown,
): PluginProviderCompletedTurnDisplay {
  if (value === undefined) return DEFAULT_COMPLETED_TURN_DISPLAY;
  if (
    typeof value !== "string" ||
    !(COMPLETED_TURN_DISPLAYS as readonly string[]).includes(value)
  ) {
    throw new Error(
      `provider "${providerId}" completedTurnDisplay must be one of ${COMPLETED_TURN_DISPLAYS.join(", ")}`,
    );
  }
  return value as PluginProviderCompletedTurnDisplay;
}
